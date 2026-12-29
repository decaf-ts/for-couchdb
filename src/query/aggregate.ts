import { Condition, GroupOperator, Operator } from "@decaf-ts/core";
import { CouchDBViewMetadata } from "../views/types";
import { resolveViewKey } from "../views/generator";
import { prefixRange } from "./range";

/**
 * @description Default upper bound on documents read by a manual aggregate scan
 * @summary Maximum number of matching documents a paginated Mango fallback may accumulate before the aggregate fails. It applies to filtered aggregates and `groupBy` queries that cannot be served by a CouchDB view/reduce. Override per statement with the `aggregateMaxDocs` flag; values of `0`, negative values, or `Infinity` disable the guard.
 * @constant
 * @type {number}
 * @memberOf module:for-couchdb
 */
export const DEFAULT_AGGREGATE_MAX_DOCS = 50000;

/**
 * @description Default page size for a manual aggregate scan
 * @summary Number of documents requested per Mango page while accumulating a manual aggregate or `groupBy` fallback result. Override per statement with the `aggregatePageSize` flag.
 * @constant
 * @type {number}
 * @memberOf module:for-couchdb
 */
export const DEFAULT_AGGREGATE_PAGE_SIZE = 1000;

type ConditionNode = {
  attr1: any;
  operator: string;
  comparison: any;
};

type ConditionLeaf = ConditionNode & { attr1: string };

type Bound = {
  value: any;
  inclusive: boolean;
  after?: boolean;
};

/**
 * @description Result of compiling a query filter against view metadata
 * @summary Discriminated union describing whether a filtered aggregate can run as a CouchDB view query or must fall back to a manual scan. In `"view"` mode, `options` holds the compiled CouchDB view query options (for example `key`, `startkey`, `endkey`, or `inclusive_end`), `empty` flags a contradictory range that matches no rows, `keyFields` are the resolved view key fields, and `matchedViewCondition` reports whether the filter was partly or fully covered by the view's metadata condition. In `"manual"` mode, `reason` explains why the filter cannot be compiled.
 * @typedef {Object} AggregateFilterPlan
 * @property {string} mode - The compilation mode: `"view"` for a server-side view query or `"manual"` for a bounded paged fallback
 * @property {Object} [options] - CouchDB view query options in `"view"` mode
 * @property {boolean} [empty] - Whether the compiled range is contradictory and matches no rows
 * @property {string[]} [keyFields] - The resolved view key fields in `"view"` mode
 * @property {boolean} [matchedViewCondition] - Whether the filter was partly or fully covered by the view metadata condition
 * @property {string} [reason] - Why the filter cannot be compiled in `"manual"` mode
 * @memberOf module:for-couchdb
 */
export type AggregateFilterPlan =
  | {
      mode: "view";
      options: Record<string, any>;
      empty: boolean;
      keyFields: string[];
      matchedViewCondition: boolean;
    }
  | {
      mode: "manual";
      reason: string;
    };

/**
 * @description Result of checking whether a `@groupBy` view can serve grouped results
 * @summary Indicates whether the view metadata is eligible for server-side `groupBy` execution. A view is ineligible when it sets `returnDocs: false`, emits a custom `value` other than `"doc"`, defines a custom `map` function, or resolves to a key that does not start with the grouped attribute. When ineligible, `reason` describes the first failed check so the statement can fall back to manual grouping.
 * @typedef {Object} GroupByViewEligibility
 * @property {boolean} eligible - Whether the `@groupBy` view can return grouped documents
 * @property {string} [reason] - Why the view is ineligible
 * @memberOf module:for-couchdb
 */
export type GroupByViewEligibility = {
  eligible: boolean;
  reason?: string;
};

function isConditionLike(value: any): value is ConditionNode {
  return (
    value instanceof Condition ||
    (!!value &&
      typeof value === "object" &&
      "attr1" in value &&
      "operator" in value &&
      "comparison" in value)
  );
}

function readNode(value: any): ConditionNode | undefined {
  if (!value || typeof value !== "object") return undefined;
  const attr1 = value.attr1;
  const operator = value.operator;
  if (typeof operator !== "string" || attr1 === undefined) return undefined;
  return { attr1, operator, comparison: value.comparison };
}

function canonicalValue(value: any): any {
  if (value instanceof Date) return { $date: value.toISOString() };
  if (value instanceof RegExp)
    return { $regex: value.source, $flags: value.flags };
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (isConditionLike(value)) return canonicalCondition(value);
  if (value && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((accum: Record<string, any>, key) => {
        accum[key] = canonicalValue(value[key]);
        return accum;
      }, {});
  }
  return value;
}

function canonicalCondition(condition: any): any {
  if (!isConditionLike(condition)) return canonicalValue(condition);
  const node = readNode(condition);
  if (!node) return canonicalValue(condition);
  return {
    attr1:
      typeof node.attr1 === "string"
        ? node.attr1
        : canonicalCondition(node.attr1),
    operator: node.operator,
    comparison: isConditionLike(node.comparison)
      ? canonicalCondition(node.comparison)
      : canonicalValue(node.comparison),
  };
}

function conditionKey(condition: any): string {
  try {
    return JSON.stringify(canonicalCondition(condition));
  } catch {
    return String(condition);
  }
}

/**
 * @description Compares two conditions for structural equivalence
 * @summary Normalizes both conditions into a canonical form (sorting object keys and encoding `Date`, `RegExp`, `bigint`, and nested condition nodes) and compares their serialized keys. Used to match query filter leaves against view metadata conditions regardless of key ordering or equivalent value encodings.
 * @param {any} left - The first condition to compare
 * @param {any} right - The second condition to compare
 * @returns {boolean} True when both conditions have the same canonical structure
 * @function conditionsEquivalent
 * @memberOf module:for-couchdb
 */
export function conditionsEquivalent(left: any, right: any): boolean {
  return conditionKey(left) === conditionKey(right);
}

function collectConjunctiveLeaves(
  condition: any,
  leaves: any[] = []
): any[] | undefined {
  const node = readNode(condition);
  if (!node) return undefined;
  if (
    node.operator === GroupOperator.AND &&
    isConditionLike(node.attr1) &&
    isConditionLike(node.comparison)
  ) {
    const left = collectConjunctiveLeaves(node.attr1, leaves);
    const right = collectConjunctiveLeaves(node.comparison, leaves);
    if (!left || !right) return undefined;
    return leaves;
  }
  leaves.push(condition);
  return leaves;
}

function coveredViewConditionLeaves(
  whereCondition: any,
  metaCondition: any
): Set<number> | undefined {
  if (metaCondition === undefined || metaCondition === null) return new Set();
  if (typeof metaCondition === "string") return undefined;
  if (!isConditionLike(metaCondition)) return undefined;
  const whereLeaves = collectConjunctiveLeaves(whereCondition);
  if (!whereLeaves) return new Set();
  if (conditionsEquivalent(whereCondition, metaCondition)) {
    return new Set(whereLeaves.map((_, index) => index));
  }
  const metaLeaves = collectConjunctiveLeaves(metaCondition);
  if (!metaLeaves || !metaLeaves.length) return new Set();
  const metaKeys = new Set(metaLeaves.map(conditionKey));
  const whereKeys = whereLeaves.map(conditionKey);
  for (const key of metaKeys) {
    if (!whereKeys.includes(key)) return undefined;
  }
  const covered = new Set<number>();
  whereKeys.forEach((key, index) => {
    if (metaKeys.has(key)) covered.add(index);
  });
  return covered;
}

function normalizeKeyValue(value: any): any {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return Number(value);
  if (Array.isArray(value)) return value.map(normalizeKeyValue);
  if (value && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      return Object.keys(value).reduce((accum: Record<string, any>, key) => {
        accum[key] = normalizeKeyValue(value[key]);
        return accum;
      }, {});
    }
  }
  return value;
}

function typeRank(value: any): number {
  if (value === null) return 0;
  if (typeof value === "boolean") return 1;
  if (typeof value === "number") return 2;
  if (typeof value === "string") return 3;
  if (Array.isArray(value)) return 4;
  return 5;
}

function compareViewValues(left: any, right: any): number {
  const leftRank = typeRank(left);
  const rightRank = typeRank(right);
  if (leftRank !== rightRank) return leftRank < rightRank ? -1 : 1;
  if (leftRank === 0) return 0;
  if (leftRank === 1) return left === right ? 0 : left ? 1 : -1;
  if (leftRank === 2 || leftRank === 3) {
    return left === right ? 0 : left < right ? -1 : 1;
  }
  if (leftRank === 4) {
    const length = Math.min(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const comparison = compareViewValues(left[index], right[index]);
      if (comparison) return comparison;
    }
    return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
  }
  const leftText = JSON.stringify(left) ?? "";
  const rightText = JSON.stringify(right) ?? "";
  return leftText === rightText ? 0 : leftText < rightText ? -1 : 1;
}

function stricterLower(existing: Bound | undefined, next: Bound): Bound {
  if (!existing) return next;
  const comparison = compareViewValues(next.value, existing.value);
  if (comparison > 0) return next;
  if (comparison < 0) return existing;
  const after = Boolean(existing.after || next.after);
  return {
    value: existing.value,
    inclusive: existing.inclusive && next.inclusive && !after,
    after,
  };
}

function stricterUpper(existing: Bound | undefined, next: Bound): Bound {
  if (!existing) return next;
  const comparison = compareViewValues(next.value, existing.value);
  if (comparison < 0) return next;
  if (comparison > 0) return existing;
  return {
    value: existing.value,
    inclusive: existing.inclusive && next.inclusive,
  };
}

function leafConstraint(
  leaf: ConditionLeaf,
  keyFields: string[],
  toColumnName: (attribute: string) => string
):
  | { lower?: Bound; upper?: Bound; empty?: boolean }
  | { reason: string } {
  const attribute = leaf.attr1;
  const leading = keyFields[0];
  let matchesLeading = attribute === leading;
  if (!matchesLeading) {
    try {
      matchesLeading = toColumnName(attribute) === leading;
    } catch {
      matchesLeading = false;
    }
  }
  if (!matchesLeading) {
    return {
      reason: `filter on "${attribute}" is not covered by the view leading key "${leading}"`,
    };
  }
  const composite = keyFields.length > 1;
  const operator = leaf.operator;
  const comparison = leaf.comparison;
  if (operator === Operator.EQUAL) {
    const value = normalizeKeyValue(comparison);
    return {
      lower: { value, inclusive: true },
      upper: { value, inclusive: true },
    };
  }
  if (operator === Operator.IN) {
    if (!Array.isArray(comparison)) {
      return { reason: `IN filter on "${attribute}" is not a list` };
    }
    if (!comparison.length) return { empty: true };
    if (comparison.length === 1) {
      const value = normalizeKeyValue(comparison[0]);
      return {
        lower: { value, inclusive: true },
        upper: { value, inclusive: true },
      };
    }
    return {
      reason: `IN filter on "${attribute}" with multiple values cannot be compiled to a reduced view query`,
    };
  }
  if (operator === Operator.STARTS_WITH) {
    if (typeof comparison !== "string") {
      return { reason: `STARTS_WITH filter on "${attribute}" requires a string` };
    }
    const range = prefixRange(comparison);
    return {
      lower: { value: range.start, inclusive: true },
      upper: { value: range.end, inclusive: false },
    };
  }
  if (operator === Operator.BETWEEN) {
    if (!Array.isArray(comparison) || comparison.length !== 2) {
      return {
        reason: `BETWEEN filter on "${attribute}" requires [min, max]`,
      };
    }
    return {
      lower: { value: normalizeKeyValue(comparison[0]), inclusive: true },
      upper: { value: normalizeKeyValue(comparison[1]), inclusive: true },
    };
  }
  if (operator === Operator.BIGGER_EQ) {
    return { lower: { value: normalizeKeyValue(comparison), inclusive: true } };
  }
  if (operator === Operator.BIGGER) {
    if (!composite) {
      return {
        reason: `exclusive lower bound ($gt) on "${attribute}" cannot be expressed as a CouchDB view startkey`,
      };
    }
    return {
      lower: {
        value: normalizeKeyValue(comparison),
        inclusive: false,
        after: true,
      },
    };
  }
  if (operator === Operator.SMALLER_EQ) {
    return { upper: { value: normalizeKeyValue(comparison), inclusive: true } };
  }
  if (operator === Operator.SMALLER) {
    return {
      upper: { value: normalizeKeyValue(comparison), inclusive: false },
    };
  }
  return {
    reason: `filter operator ${operator} on "${attribute}" cannot be compiled to a view key constraint`,
  };
}

function boundsToViewOptions(
  keyFields: string[],
  lower?: Bound,
  upper?: Bound
): Record<string, any> {
  const options: Record<string, any> = {};
  if (!lower && !upper) return options;
  if (keyFields.length > 1) {
    if (
      lower &&
      upper &&
      compareViewValues(lower.value, upper.value) === 0 &&
      lower.inclusive &&
      upper.inclusive
    ) {
      options.startkey = [lower.value];
      options.endkey = [lower.value, {}];
      return options;
    }
    if (lower) {
      options.startkey = lower.after
        ? [lower.value, {}]
        : [lower.value];
    }
    if (upper) {
      if (upper.inclusive) {
        options.endkey = [upper.value, {}];
      } else {
        options.endkey = [upper.value];
        options.inclusive_end = false;
      }
    }
    return options;
  }
  if (
    lower &&
    upper &&
    compareViewValues(lower.value, upper.value) === 0 &&
    lower.inclusive &&
    upper.inclusive
  ) {
    options.key = lower.value;
    return options;
  }
  if (lower) options.startkey = lower.value;
  if (upper) {
    options.endkey = upper.value;
    if (!upper.inclusive) options.inclusive_end = false;
  }
  return options;
}

/**
 * @description Determines whether a `@groupBy` view can return grouped documents
 * @summary Checks the view metadata for server-side `groupBy` eligibility, rejecting views with `returnDocs: false`, a custom `value` other than `"doc"`, a custom `map` function whose emitted values cannot be verified as documents, or a resolved key whose leading field is not the grouped attribute. The returned `reason` describes the first failing check.
 * @param {CouchDBViewMetadata} meta - The `@groupBy` view metadata to inspect
 * @returns {GroupByViewEligibility} The eligibility decision and an optional reason when ineligible
 * @function evaluateGroupByViewEligibility
 * @memberOf module:for-couchdb
 */
export function evaluateGroupByViewEligibility(
  meta: CouchDBViewMetadata
): GroupByViewEligibility {
  if (meta.returnDocs === false) {
    return {
      eligible: false,
      reason:
        "groupBy view metadata has returnDocs: false and cannot return grouped documents",
    };
  }
  if (meta.value !== undefined && meta.value !== "doc") {
    return {
      eligible: false,
      reason: "groupBy view emits a custom value instead of documents",
    };
  }
  if (meta.map !== undefined) {
    return {
      eligible: false,
      reason:
        "groupBy view uses a custom map function whose emitted values cannot be verified as documents",
    };
  }
  const keyFields = resolveViewKey(meta);
  if (!keyFields.length || keyFields[0] !== meta.attribute) {
    return {
      eligible: false,
      reason: `groupBy view key does not start with "${meta.attribute}"`,
    };
  }
  return { eligible: true };
}

/**
 * @description Compiles a query filter into CouchDB view key constraints
 * @summary Inspects a conjunctive where condition against the target view metadata and decides whether the filter can be served by a view query or needs a manual fallback. Conditions already covered by the view's metadata condition are skipped. Compilable constraints on the view's leading key field are `EQUAL`, single-item `IN`, `STARTS_WITH`, `BETWEEN`, `>=`, `<=`, `>`, and `<`, with composite greater-than keys supported on multi-field views; contradictory ranges (an empty `IN` list or an invalid lower/upper comparison) produce `"view"` mode with `empty: true`. Unsupported operators, non-leading-key filters, multi-value `IN` filters, exclusive bounds on single-key views, and conditions that cannot be matched against the view metadata produce `"manual"` mode with a reason.
 * @param {Condition<any>} whereCondition - The statement's where condition, if any
 * @param {CouchDBViewMetadata} meta - The view metadata providing the key fields and metadata condition
 * @param {function(string): string} toColumnName - Maps a model attribute to its stored column name
 * @returns {AggregateFilterPlan} The compiled view options or the manual fallback reason
 * @function compileAggregateViewFilter
 * @mermaid
 * %%{init: {"theme":"base","themeVariables":{"actorBkg":"#eef4ff","actorBorder":"#a9c4f5","actorTextColor":"#1f2937","activationBkgColor":"#eef4ff","activationBorderColor":"#a9c4f5","signalColor":"#1f2937","signalTextColor":"#1f2937"}}}%%
 * sequenceDiagram
 *   autonumber
 *   participant Statement
 *   participant Compiler as compileAggregateViewFilter
 *   participant Key as leafConstraint
 *
 *   Statement->>Compiler: compileAggregateViewFilter(whereCondition, meta, toColumnName)
 *   activate Compiler
 *   Compiler->>Compiler: resolveViewKey(meta)
 *   alt no where condition
 *     Compiler-->>Statement: view plan with empty options
 *   else where condition present
 *     Compiler->>Compiler: flatten conjunctive leaves
 *     Compiler->>Compiler: match against meta.condition
 *     loop each uncovered leaf
 *       Compiler->>Key: leafConstraint(leaf, keyFields, toColumnName)
 *       activate Key
 *       alt unsupported or uncovered operator
 *         Key-->>Compiler: reason
 *         deactivate Key
 *         Compiler-->>Statement: manual plan with reason
 *       else supported constraint
 *         Key-->>Compiler: lower/upper bound or empty
 *         deactivate Key
 *       end
 *     end
 *     Compiler->>Compiler: merge bounds and detect contradictory range
 *     Compiler-->>Statement: view plan (empty or compiled key options)
 *   end
 *   deactivate Compiler
 * @memberOf module:for-couchdb
 */
export function compileAggregateViewFilter(
  whereCondition: Condition<any> | undefined,
  meta: CouchDBViewMetadata,
  toColumnName: (attribute: string) => string
): AggregateFilterPlan {
  const keyFields = resolveViewKey(meta);
  if (!whereCondition) {
    return {
      mode: "view",
      options: {},
      empty: false,
      keyFields,
      matchedViewCondition: false,
    };
  }
  const whereLeaves = collectConjunctiveLeaves(whereCondition);
  if (!whereLeaves || !whereLeaves.length) {
    return {
      mode: "manual",
      reason: "query filter cannot be inspected for view-key compilation",
    };
  }
  const covered = coveredViewConditionLeaves(
    whereCondition,
    meta.condition
  );
  if (!covered) {
    return {
      mode: "manual",
      reason:
        typeof meta.condition === "string"
          ? "view has a raw map condition that cannot be verified against the query filter"
          : "view map condition imposes a different filter than the query where clause",
    };
  }
  let lower: Bound | undefined;
  let upper: Bound | undefined;
  let empty = false;
  for (let index = 0; index < whereLeaves.length; index += 1) {
    if (covered.has(index)) continue;
    const node = readNode(whereLeaves[index]);
    if (!node || typeof node.attr1 !== "string") {
      return {
        mode: "manual",
        reason:
          "query filter uses a grouped or non-attribute condition that cannot be compiled to a view key",
      };
    }
    const constraint = leafConstraint(
      node as ConditionLeaf,
      keyFields,
      toColumnName
    );
    if ("reason" in constraint) {
      return { mode: "manual", reason: constraint.reason };
    }
    if (constraint.empty) {
      empty = true;
      continue;
    }
    if (constraint.lower) lower = stricterLower(lower, constraint.lower);
    if (constraint.upper) upper = stricterUpper(upper, constraint.upper);
  }
  if (empty) {
    return {
      mode: "view",
      options: {},
      empty: true,
      keyFields,
      matchedViewCondition: covered.size > 0,
    };
  }
  if (keyFields.length === 1 && lower && !lower.inclusive) {
    return {
      mode: "manual",
      reason:
        "exclusive lower bound cannot be expressed as a single-key CouchDB view range",
    };
  }
  if (lower && upper) {
    const comparison = compareViewValues(lower.value, upper.value);
    if (
      comparison > 0 ||
      (comparison === 0 && (!lower.inclusive || !upper.inclusive))
    ) {
      return {
        mode: "view",
        options: {},
        empty: true,
        keyFields,
        matchedViewCondition: covered.size > 0,
      };
    }
  }
  return {
    mode: "view",
    options: boundsToViewOptions(keyFields, lower, upper),
    empty: false,
    keyFields,
    matchedViewCondition: covered.size > 0,
  };
}

/**
 * @description Creates an empty group accumulator
 * @summary Returns a `Map` keyed by serialized group keys so keys such as `constructor`, `prototype`, or `__proto__` cannot collide with or pollute object prototypes during grouping.
 * @returns {Map<string, any[]>} A new empty grouping map
 * @function createGroupMap
 * @memberOf module:for-couchdb
 */
export function createGroupMap(): Map<string, any[]> {
  return new Map();
}

/**
 * @description Appends a value to a keyed group bucket
 * @summary Adds `value` to the existing array for `key` in the grouping map, creating the bucket when the key is first seen. Using a `Map` avoids prototype-key collisions.
 * @param {Map<string, any[]>} map - The grouping map to update
 * @param {string} key - The serialized group key
 * @param {any} value - The value to append to the group
 * @returns {void}
 * @function appendToGroupMap
 * @memberOf module:for-couchdb
 */
export function appendToGroupMap(
  map: Map<string, any[]>,
  key: string,
  value: any
): void {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

/**
 * @description Materializes a grouping map into a plain object
 * @summary Copies every map entry onto an own enumerable data property of a normal-prototype object with `Object.defineProperty`, so keys such as `__proto__`, `constructor`, or `prototype` become ordinary properties instead of mutating the prototype. Map insertion order is preserved.
 * @template T The type of values stored in each group bucket
 * @param {Map<string, T[]>} map - The grouping map to materialize
 * @returns {Record<string, T[]>} An own-property normal-prototype object mapping group keys to their values
 * @function groupMapToRecord
 * @memberOf module:for-couchdb
 */
export function groupMapToRecord<T>(
  map: Map<string, T[]>
): Record<string, T[]> {
  const record: Record<string, T[]> = {};
  for (const [key, values] of map) {
    Object.defineProperty(record, key, {
      value: values,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return record;
}
