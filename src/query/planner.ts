import { OrderDirection } from "@decaf-ts/core";
import { Model } from "@decaf-ts/decorator-validation";
import { Constructor } from "@decaf-ts/decoration";
import { CouchDBKeys } from "../constants";
import { CouchDBGroupOperator, CouchDBOperator } from "./constants";
import { MangoQuery, MangoSelector, SortOrder } from "../types";
import {
  generateIndexName,
  generateModelIndexName,
} from "../indexes/generator";
import { IndexPlanningError } from "../errors/IndexPlanningError";
import {
  BoundedWarningDedupSet,
  MAX_WARNING_DEDUP_KEYS,
  redactSelectorShape,
  safeJsonStringify,
} from "./redact";

/**
 * @description Candidate Mango index considered by the query planner.
 * @summary Candidate Mango index considered by the query planner.
 */
export type MangoIndexCandidate = {
  name: string;
  ddoc: string;
  fields: string[];
  direction?: OrderDirection;
  source: "table" | "defaultQuery" | "index";
};

/**
 * @description Result of resolving a usable Mango index for a query.
 * @summary Result of resolving a usable Mango index for a query.
 */
export interface MangoIndexResolution {
  candidate: MangoIndexCandidate;
  use_index: string | [string, string];
}

/**
 * @description Diagnostic log collected while planning a Mango query.
 * @summary Diagnostic log collected while planning a Mango query.
 */
export type MangoPlannerLog = {
  debug?: (message: string) => void;
  warn?: (message: string) => void;
};

/**
 * @description Normalized description of a required Mango index.
 * @summary Normalized description of a required Mango index.
 */
export type RequiredMangoIndexShape = {
  tableName: string;
  modelName: string;
  equalityFields: string[];
  rangeFields: string[];
  sortFields: string[];
  sortDirection?: OrderDirection;
  requiredFields: string[];
};

/**
 * @description Index declaration produced from a reversed sort requirement.
 * @summary Index declaration produced from a reversed sort requirement.
 */
export type ReversedIndexDeclaration = {
  attribute: string;
  compositions: string[];
  directions: OrderDirection[];
  name: string;
  ddoc: string;
  fields: Array<string | Record<string, OrderDirection>>;
  decorator: string;
};

const SCAN_PRONE_OPERATORS = new Set([
  "$or",
  "$regex",
  "$nin",
  "$not",
  "$ne",
  "$nor",
]);

const REPORTED_UNATTACHABLE_INDEX = new BoundedWarningDedupSet(
  MAX_WARNING_DEDUP_KEYS
);

function getSortShape(query: MangoQuery): unknown {
  try {
    return (query.sort || []).map((entry) => {
      const normalized = normalizeSortField(entry);
      return normalized
        ? { field: normalized.field, direction: normalized.direction ?? null }
        : null;
    });
  } catch {
    return "<unserializable>";
  }
}

/**
 * @description Warns once per query shape when a generated index cannot be attached
 * @summary Builds a key from the model name, selector, and sort, skips logging when that key has already been reported, and otherwise logs an actionable message explaining that generated indexes cannot be attached to `$or`/`$nor` selectors.
 * @param {Constructor} [clazz] - The model constructor being planned
 * @param {MangoQuery} query - The query whose selector uses `$or` or `$nor`
 * @param {MangoPlannerLog} [log] - Optional logger receiving the warning
 * @returns {void}
 */
function warnUnattachableIndex(
  clazz: Constructor | undefined,
  query: MangoQuery,
  log?: MangoPlannerLog
): void {
  if (!clazz || !log?.warn) return;
  const key = safeJsonStringify({
    model: clazz.name,
    selector: redactSelectorShape(query.selector),
    sort: getSortShape(query),
  });
  if (!REPORTED_UNATTACHABLE_INDEX.track(key)) return;
  log.warn(
    `Cannot attach a generated CouchDB use_index to ${clazz.name}: the selector uses $or/$nor. Split it into per-branch equality/range queries with matching @index declarations.`
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function selectorContainsOperator(node: any, operator: string): boolean {
  if (!node || typeof node !== "object") return false;

  if (Array.isArray(node)) {
    return node.some((child) => selectorContainsOperator(child, operator));
  }

  return Object.entries(node).some(
    ([key, value]) => key === operator || selectorContainsOperator(value, operator)
  );
}

/**
 * @description Normalizes a Mango sort field into its canonical form.
 * @summary Normalizes a Mango sort field into its canonical form.
 * @param {any} entry - The entry input.
 * @returns {any} The resulting value.
 */
export function normalizeSortField(
  entry: SortOrder
): { field: string; direction?: OrderDirection } | undefined {
  if (typeof entry === "string") {
    return { field: entry };
  }

  if (Array.isArray(entry)) {
    return entry.length ? { field: String(entry[0]) } : undefined;
  }

  const [field, direction] = Object.entries(entry || {})[0] || [];
  if (!field) return undefined;

  return {
    field,
    direction: String(direction || OrderDirection.ASC).toLowerCase() as OrderDirection,
  };
}

/**
 * @description Extracts sort field names from a Mango sort specification.
 * @summary Extracts sort field names from a Mango sort specification.
 * @param {any} query - The query input.
 * @returns {any} The resulting value.
 */
export function getSortFields(query: MangoQuery): string[] {
  return (query.sort || [])
    .map(normalizeSortField)
    .filter(Boolean)
    .map((entry) => entry!.field);
}

/**
 * @description Returns the direction for a Mango sort field.
 * @summary Returns the direction for a Mango sort field.
 * @param {any} query - The query input.
 * @returns {any} The resulting value.
 */
export function getSortDirection(
  query: MangoQuery
): OrderDirection | undefined {
  return (query.sort || [])
    .map(normalizeSortField)
    .find(Boolean)?.direction;
}

/**
 * @description Collects fields matched by equality-like selector operators
 * @summary Walks the selector, including `$and` and `$or` branches, and adds every field constrained by `$eq` or `$in`, or by a direct non-object value. `$in` is treated as equality-like so membership queries can score index candidates, and it is no longer considered scan-prone.
 * @param {MangoSelector} [selector={}] - The Mango selector to inspect
 * @returns {Set<string>} The equality-like field names
 * @function getEqualitySelectorFields
 * @memberOf module:for-couchdb
 */
export function getEqualitySelectorFields(
  selector: MangoSelector = {}
): Set<string> {
  const fields = new Set<string>();

  const visit = (node: any): void => {
    if (!node || typeof node !== "object") return;

    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }

    if (Array.isArray(node[CouchDBGroupOperator.AND])) {
      node[CouchDBGroupOperator.AND].forEach(visit);
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === CouchDBGroupOperator.OR || key === CouchDBGroupOperator.AND) {
        visit(value);
        continue;
      }

      if (!isPlainObject(value)) {
        fields.add(key);
        continue;
      }

      if (
        Object.prototype.hasOwnProperty.call(value, CouchDBOperator.EQUAL) ||
        Object.prototype.hasOwnProperty.call(value, CouchDBOperator.IN)
      ) {
        fields.add(key);
      }
    }
  };

  visit(selector);
  return fields;
}

/**
 * @description Collects fields used in range selectors of a Mango query.
 * @summary Collects fields used in range selectors of a Mango query.
 * @param {any} selector - The selector input.
 * @returns {any} The resulting value.
 */
export function getRangeSelectorFields(
  selector: MangoSelector = {}
): Set<string> {
  const fields = new Set<string>();

  const visit = (node: any): void => {
    if (!node || typeof node !== "object") return;

    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }

    if (Array.isArray(node[CouchDBGroupOperator.AND])) {
      node[CouchDBGroupOperator.AND].forEach(visit);
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === CouchDBGroupOperator.OR || key === CouchDBGroupOperator.AND) {
        visit(value);
        continue;
      }

      if (!isPlainObject(value)) continue;

      if (
        Object.prototype.hasOwnProperty.call(value, CouchDBOperator.BIGGER) ||
        Object.prototype.hasOwnProperty.call(value, CouchDBOperator.BIGGER_EQ) ||
        Object.prototype.hasOwnProperty.call(value, CouchDBOperator.SMALLER) ||
        Object.prototype.hasOwnProperty.call(value, CouchDBOperator.SMALLER_EQ)
      ) {
        fields.add(key);
      }
    }
  };

  visit(selector);
  return fields;
}

/**
 * @description Collects fields constrained by strict equality in a Mango selector
 * @summary Walks the selector, including `$and` and `$or` branches, and adds every field constrained by a direct non-object value or an explicit `$eq` operator. Unlike {@link getEqualitySelectorFields}, `$in` is excluded because CouchDB only uses a leading index field to satisfy a sort when the selector matches it by strict equality.
 * @param {MangoSelector} [selector={}] - The Mango selector to inspect
 * @returns {Set<string>} The strictly equality-constrained field names
 */
function getStrictEqualitySelectorFields(
  selector: MangoSelector = {}
): Set<string> {
  const fields = new Set<string>();

  const visit = (node: any): void => {
    if (!node || typeof node !== "object") return;

    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }

    if (Array.isArray(node[CouchDBGroupOperator.AND])) {
      node[CouchDBGroupOperator.AND].forEach(visit);
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === CouchDBGroupOperator.OR || key === CouchDBGroupOperator.AND) {
        visit(value);
        continue;
      }

      if (!isPlainObject(value)) {
        fields.add(key);
        continue;
      }

      if (Object.prototype.hasOwnProperty.call(value, CouchDBOperator.EQUAL)) {
        fields.add(key);
      }
    }
  };

  visit(selector);
  return fields;
}

/**
 * @description Reports whether a generated index candidate can serve a query without CouchDB rejecting `use_index`
 * @summary Mirrors the validity rules CouchDB Mango applies to an index used for a query. Without a sort, every candidate field must be selector-constrained through equality, `$in`, or a range operator. With a sort, the first sorted field must appear in the candidate; every candidate field before it must be strictly equality-constrained (direct value or `$eq`), the sorted fields must match a contiguous candidate segment in order, and any trailing candidate fields must be selector-constrained. `$in` counts as a constraint, so a trailing field matched by `$in` is accepted, but a leading field matched only by `$in` is rejected.
 * @param {MangoIndexCandidate} candidate - The generated index candidate to evaluate
 * @param {Set<string>} strictEqualityFields - Fields constrained by strict equality (direct value or `$eq`), including the table field
 * @param {Set<string>} constrainedFields - Fields constrained by equality, `$in`, or range operators, including the table field
 * @param {string[]} sortFields - The query's ordered sort fields
 * @returns {boolean} `true` when the candidate is usable for the query shape, `false` otherwise
 */
function isCandidateUsableForQuery(
  candidate: MangoIndexCandidate,
  strictEqualityFields: Set<string>,
  constrainedFields: Set<string>,
  sortFields: string[]
): boolean {
  const fields = candidate.fields;

  if (!sortFields.length) {
    return fields.every((field) => constrainedFields.has(field));
  }

  const firstSortIndex = fields.indexOf(sortFields[0]);
  if (firstSortIndex === -1) return false;

  for (let i = 0; i < firstSortIndex; i += 1) {
    if (!strictEqualityFields.has(fields[i])) return false;
  }

  for (let i = 0; i < sortFields.length; i += 1) {
    if (fields[firstSortIndex + i] !== sortFields[i]) return false;
  }

  for (let i = firstSortIndex + sortFields.length; i < fields.length; i += 1) {
    if (!constrainedFields.has(fields[i])) return false;
  }

  return true;
}

function collectGeneratedIndexEntries(clazz: Constructor): MangoIndexCandidate[] {
  const tableName = Model.tableName(clazz);
  const candidates: MangoIndexCandidate[] = [];

  const tableIndexName = generateIndexName([CouchDBKeys.TABLE]);
  candidates.push({
    name: tableIndexName,
    ddoc: tableIndexName,
    fields: [CouchDBKeys.TABLE],
    source: "table",
  });

  let defaultQueryAttrs: string[];
  try {
    defaultQueryAttrs = Model.defaultQueryAttributes(clazz) as string[];
  } catch {
    defaultQueryAttrs = [];
  }

  for (const attr of defaultQueryAttrs) {
    const baseName = generateIndexName([tableName, attr, "defaultQuery"]);
    candidates.push({
      name: baseName,
      ddoc: baseName,
      fields: [CouchDBKeys.TABLE, attr],
      source: "defaultQuery",
    });

    for (const direction of [OrderDirection.ASC, OrderDirection.DSC]) {
      const sortedName = generateIndexName(
        [tableName, attr, "defaultQuery"],
        direction
      );
      candidates.push({
        name: sortedName,
        ddoc: sortedName,
        fields: [CouchDBKeys.TABLE, attr],
        direction,
        source: "defaultQuery",
      });
    }
  }

  const modelIndexes = Model.indexes(clazz) as Record<
    string,
    Record<string, any>
  >;

  Object.entries(modelIndexes || {}).forEach(([fieldKey, value]) => {
    Object.values(value || {}).forEach((metadataValue) => {
      if (!metadataValue || !isPlainObject(metadataValue)) return;

      const meta = metadataValue as {
        directions?: Array<OrderDirection | string>;
        compositions?: string[];
      };
      const compositions = meta.compositions || [];
      const directions = meta.directions || [OrderDirection.ASC];
      const fields = [CouchDBKeys.TABLE, fieldKey, ...compositions];

      const baseName = generateModelIndexName(tableName, fieldKey, compositions);
      candidates.push({
        name: baseName,
        ddoc: baseName,
        fields,
        source: "index",
      });

      const validDirections = Array.from(
        new Set(directions.map((dir) => String(dir).toLowerCase()))
      ).filter(
        (dir): dir is OrderDirection =>
          dir === OrderDirection.ASC || dir === OrderDirection.DSC
      );

      for (const direction of validDirections) {
        const sortedName = generateModelIndexName(
          tableName,
          fieldKey,
          compositions,
          direction
        );
        candidates.push({
          name: sortedName,
          ddoc: sortedName,
          fields,
          direction,
          source: "index",
        });
      }
    });
  });

  return candidates;
}

/**
 * @description Builds candidate generated indexes for a collection model.
 * @summary Builds candidate generated indexes for a collection model.
 * @param {any} clazz - The clazz input.
 * @returns {any} The resulting value.
 */
export function buildGeneratedIndexCandidates(
  clazz: Constructor
): MangoIndexCandidate[] {
  return collectGeneratedIndexEntries(clazz);
}

/**
 * @description Finds a generated index candidate by its name.
 * @summary Finds a generated index candidate by its name.
 * @param {any} clazz - The clazz input.
 * @param {any} expectedName - The expectedName input.
 * @returns {any} The resulting value.
 */
export function findGeneratedIndexCandidateByName(
  clazz: Constructor,
  expectedName: string
): MangoIndexCandidate | undefined {
  return collectGeneratedIndexEntries(clazz).find(
    (candidate) =>
      candidate.name === expectedName || candidate.ddoc === expectedName
  );
}

/**
 * @description Selects a generated CouchDB index that can safely serve a Mango query
 * @summary Returns `undefined` when the query already sets `use_index` or combines selector branches with `$or`/`$nor`, because a single generated named index cannot be proven valid for those selectors. Otherwise collects generated candidates and rejects any candidate CouchDB Mango would refuse for the query shape, as enforced by {@link isCandidateUsableForQuery}. Remaining candidates are filtered by optional sort coverage and scored by equality, range, and sort coverage, source (`defaultQuery` before `@index`), and direction match; the highest-scoring candidate wins, with ties broken toward fewer fields. Returns `undefined` when no candidate satisfies the query.
 * @param {Constructor} clazz - The model constructor whose `@index` metadata and table name describe the candidates
 * @param {MangoQuery} query - The Mango query to resolve an index for
 * @param {Object} [options={}] - Resolution options
 * @param {boolean} [options.preserveDefaultQuery=true] - Allow default query indexes to satisfy the query shape
 * @param {boolean} [options.requireSortCoverage=false] - Require candidates to cover the query sort
 * @returns {MangoIndexResolution | undefined} The selected candidate and its `use_index` value, or `undefined` when none is usable
 * @function resolveGeneratedIndexForQuery
 * @memberOf module:for-couchdb
 */
export function resolveGeneratedIndexForQuery(
  clazz: Constructor,
  query: MangoQuery,
  options: {
    preserveDefaultQuery?: boolean;
    requireSortCoverage?: boolean;
  } = {}
): MangoIndexResolution | undefined {
  if (query.use_index) return undefined;

  // A single named index cannot be proven valid for selectors combining
  // branches via $or/$nor, since CouchDB only treats an index as usable when
  // its leading fields constrain every branch of the selector. Forcing a
  // use_index hint here causes CouchDB to reject it as "not a valid index for
  // this query" - so let CouchDB pick (or fall back) on its own instead.
  if (
    selectorContainsOperator(query.selector, CouchDBGroupOperator.OR) ||
    selectorContainsOperator(query.selector, "$nor")
  ) {
    return undefined;
  }

  const preserveDefaultQuery = options.preserveDefaultQuery !== false;
  const candidates = collectGeneratedIndexEntries(clazz);
  const equalityFields = getEqualitySelectorFields(query.selector);
  const rangeFields = getRangeSelectorFields(query.selector);
  const strictEqualityFields = getStrictEqualitySelectorFields(query.selector);
  const sortFields = getSortFields(query);
  const sortDirection = getSortDirection(query);

  equalityFields.add(CouchDBKeys.TABLE);
  strictEqualityFields.add(CouchDBKeys.TABLE);
  const constrainedFields = new Set<string>([
    ...equalityFields,
    ...rangeFields,
  ]);

  const scored = candidates
    .map((candidate) => {
      if (
        candidate.direction &&
        sortDirection &&
        candidate.direction !== sortDirection
      ) {
        return undefined;
      }

      if (!candidate.fields.includes(CouchDBKeys.TABLE)) return undefined;
      if (candidate.fields[0] !== CouchDBKeys.TABLE) return undefined;

      if (
        !isCandidateUsableForQuery(
          candidate,
          strictEqualityFields,
          constrainedFields,
          sortFields
        )
      ) {
        return undefined;
      }

      const candidateFields = candidate.fields.filter(
        (field) => field !== CouchDBKeys.TABLE
      );
      const coversAllSort =
        sortFields.length === 0 ||
        sortFields.every((field) => candidateFields.includes(field));
      const coversSomeSort = sortFields.some((field) =>
        candidateFields.includes(field)
      );
      const coversAllRange =
        rangeFields.size === 0 ||
        Array.from(rangeFields).every((field) => candidateFields.includes(field));
      const coversSomeRange = Array.from(rangeFields).some((field) =>
        candidateFields.includes(field)
      );

      if (options.requireSortCoverage && sortFields.length && !coversAllSort) {
        return undefined;
      }

      const equalityCoverage = candidateFields.filter((field) =>
        equalityFields.has(field)
      ).length;
      const rangeCoverage = candidateFields.filter((field) =>
        rangeFields.has(field)
      ).length;
      const sortCoverage = candidateFields.filter((field) =>
        sortFields.includes(field)
      ).length;

      if (!equalityCoverage && !rangeCoverage && !sortCoverage) {
        return undefined;
      }

      let score = 0;
      if (candidate.source === "defaultQuery" && preserveDefaultQuery) {
        score += 100;
      }
      if (candidate.source === "index") score += 50;
      score += equalityCoverage * 30;
      score += rangeCoverage * 25;
      score += sortCoverage * 20;
      if (coversAllSort && sortFields.length) score += 20;
      if (coversAllRange && rangeFields.size) score += 20;
      if (coversSomeSort) score += 5;
      if (coversSomeRange) score += 5;
      if (candidate.direction && sortDirection) score += 10;

      return { candidate, score };
    })
    .filter(Boolean) as Array<{ candidate: MangoIndexCandidate; score: number }>;

  if (!scored.length) return undefined;

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.candidate.fields.length - b.candidate.fields.length;
  });

  const best = scored[0].candidate;
  return {
    candidate: best,
    use_index: [best.ddoc, best.name],
  };
}

/**
 * @description Returns the normalized shape of a required Mango index.
 * @summary Returns the normalized shape of a required Mango index.
 * @param {any} clazz - The clazz input.
 * @param {any} query - The query input.
 * @returns {any} The resulting value.
 */
export function getRequiredMangoIndexShape(
  clazz: Constructor,
  query: MangoQuery
): RequiredMangoIndexShape {
  const tableName = Model.tableName(clazz);
  const modelName = clazz.name;
  const equalityFields = Array.from(getEqualitySelectorFields(query.selector));
  const rangeFields = Array.from(getRangeSelectorFields(query.selector));
  const sortFields = getSortFields(query);
  const sortDirection = getSortDirection(query);
  const requiredFields: string[] = [CouchDBKeys.TABLE];

  for (const field of equalityFields) {
    if (field !== CouchDBKeys.TABLE && !requiredFields.includes(field)) {
      requiredFields.push(field);
    }
  }
  for (const field of rangeFields) {
    if (field !== CouchDBKeys.TABLE && !requiredFields.includes(field)) {
      requiredFields.push(field);
    }
  }
  for (const field of sortFields) {
    if (field !== CouchDBKeys.TABLE && !requiredFields.includes(field)) {
      requiredFields.push(field);
    }
  }

  return {
    tableName,
    modelName,
    equalityFields,
    rangeFields,
    sortFields,
    sortDirection,
    requiredFields,
  };
}

/**
 * @description Converts a required index shape into an index declaration.
 * @summary Converts a required index shape into an index declaration.
 * @param {any} clazz - The clazz input.
 * @param {any} query - The query input.
 * @returns {any} The resulting value.
 */
export function reverseRequiredShapeToIndexDeclaration(
  clazz: Constructor,
  query: MangoQuery
): ReversedIndexDeclaration {
  const shape = getRequiredMangoIndexShape(clazz, query);
  const nonTableFields = shape.requiredFields.filter(
    (field) => field !== CouchDBKeys.TABLE
  );

  if (!nonTableFields.length) {
    throw new IndexPlanningError(
      "Cannot infer @index declaration for query with no model fields.",
      {
        modelName: shape.modelName,
        tableName: shape.tableName,
        attribute: "",
        compositions: [],
        directions: [],
        expectedName: "",
        expectedDdoc: "",
        expectedFields: [CouchDBKeys.TABLE],
        decorator: "",
      },
      query
    );
  }

  const attribute = nonTableFields[0];
  const compositions = nonTableFields.slice(1);
  const direction = shape.sortDirection || OrderDirection.ASC;
  const name = generateModelIndexName(
    shape.tableName,
    attribute,
    compositions,
    direction
  );
  const fields: Array<string | Record<string, OrderDirection>> = [
    { [CouchDBKeys.TABLE]: direction },
    { [attribute]: direction },
    ...compositions.map((field) => ({ [field]: direction })),
  ];

  const decorator = [
    "@index({",
    compositions.length
      ? `  compositions: ${JSON.stringify(compositions)},`
      : undefined,
    `  directions: ${JSON.stringify([direction])}`,
    "})",
    `${attribute}!: <type>;`,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    attribute,
    compositions,
    directions: [direction],
    name,
    ddoc: name,
    fields,
    decorator,
  };
}

/**
 * @description Attaches or validates a generated CouchDB `use_index` hint for a query
 * @summary Resolves a generated index candidate from model metadata, rejecting candidates CouchDB Mango would refuse for the query shape, and, when found, assigns `query.use_index`. When no candidate is found, the selector uses `$or`/`$nor`, and named indexes are not explicitly disabled, it logs an actionable warning once per model, selector, and sort shape explaining that generated indexes cannot be attached and suggesting per-branch equality/range queries with matching `@index` declarations. When `options.requireIndex` is true it throws {@link IndexPlanningError} describing the index declaration to add. `$in` conditions count as equality selectors for candidate scoring.
 * @param {Constructor} [clazz] - The model constructor used to resolve generated indexes
 * @param {MangoQuery} query - The query to inspect and optionally annotate
 * @param {MangoPlannerLog} [log] - Optional logger receiving debug and warning messages
 * @param {Object} [options={}] - Planner options
 * @param {boolean} [options.preserveDefaultQuery=true] - Allow default query indexes to satisfy the shape
 * @param {boolean} [options.requireSortCoverage=false] - Require candidates to cover the query sort
 * @param {boolean} [options.requireIndex=false] - Throw when no generated index can satisfy the query
 * @param {boolean} [options.forceNamedIndexes] - When explicitly `false`, skip named-index attachment and unattachable-index warnings
 * @returns {void}
 * @throws {IndexPlanningError} When `requireIndex` is true and no generated index satisfies the query
 * @function attachGeneratedUseIndex
 * @memberOf module:for-couchdb
 */
export function attachGeneratedUseIndex(
  clazz: Constructor | undefined,
  query: MangoQuery,
  log?: MangoPlannerLog,
  options: {
    preserveDefaultQuery?: boolean;
    requireSortCoverage?: boolean;
    requireIndex?: boolean;
    forceNamedIndexes?: boolean;
  } = {}
): void {
  if (!clazz || query.use_index) return;

  if (options.forceNamedIndexes === false && !options.requireIndex) {
    return;
  }

  const hasOrNor =
    selectorContainsOperator(query.selector, CouchDBGroupOperator.OR) ||
    selectorContainsOperator(query.selector, "$nor");
  const resolved = resolveGeneratedIndexForQuery(clazz, query, {
    preserveDefaultQuery: options.preserveDefaultQuery ?? true,
    requireSortCoverage: options.requireSortCoverage ?? false,
  });

  if (resolved) {
    query.use_index = resolved.use_index;
    log?.debug?.(
      `Attached Mango use_index=${JSON.stringify(resolved.use_index)} from ${resolved.candidate.source} metadata`
    );
    return;
  }

  if (hasOrNor && options.forceNamedIndexes !== false) {
    warnUnattachableIndex(clazz, query, log);
  }

  if (!options.requireIndex) return;

  const reversed = reverseRequiredShapeToIndexDeclaration(clazz, query);
  throw new IndexPlanningError(
    [
      "No generated CouchDB index can satisfy this Mango query.",
      "",
      `Model: ${clazz.name}`,
      `Table: ${shapeTableName(clazz)}`,
      "",
      "To allow this query, declare the following index on the model attribute:",
      "",
      reversed.decorator,
      "",
      "Then regenerate/deploy indexes.",
      "",
      "Expected generated index:",
      `  ddoc: ${reversed.ddoc}`,
      `  name: ${reversed.name}`,
      `  fields: ${JSON.stringify(reversed.fields)}`,
    ].join("\n"),
    {
      modelName: clazz.name,
      tableName: shapeTableName(clazz),
      attribute: reversed.attribute,
      compositions: reversed.compositions,
      directions: reversed.directions,
      expectedName: reversed.name,
      expectedDdoc: reversed.ddoc,
      expectedFields: reversed.fields,
      decorator: reversed.decorator,
    },
    query
  );
}

function shapeTableName(clazz: Constructor): string {
  return Model.tableName(clazz);
}

/**
 * @description Enforces that a query uses an appropriate generated index.
 * @summary Enforces that a query uses an appropriate generated index.
 * @param {any} clazz - The clazz input.
 * @param {any} query - The query input.
 * @param {any} log - The log input.
 * @param {any} options - The options input.
 * @returns {any} The resulting value.
 */
export function requireGeneratedUseIndex(
  clazz: Constructor,
  query: MangoQuery,
  log?: MangoPlannerLog,
  options: {
    requireSortCoverage?: boolean;
  } = {}
): void {
  attachGeneratedUseIndex(clazz, query, log, {
    preserveDefaultQuery: true,
    requireSortCoverage: options.requireSortCoverage ?? true,
    requireIndex: true,
    forceNamedIndexes: true,
  });
}

const REPORTED_SCAN_PRONE = new BoundedWarningDedupSet(
  MAX_WARNING_DEDUP_KEYS
);

const REPORTED_MANUAL_AGGREGATE = new BoundedWarningDedupSet(
  MAX_WARNING_DEDUP_KEYS
);

/**
 * @description Builds a planner hint for a manually scanned aggregate
 * @summary Produces an actionable message explaining that a CouchDB aggregate or `groupBy` could not be served by a server-side view/reduce and which decorator metadata would let CouchDB compute it, using `@groupBy({ ... })` for groupBy, `@sum()` plus `@count()` for average, and `@<kind>(...)` otherwise. When the query was filtered, the hint also suggests matching the view metadata condition or constraining the filter to the view leading key.
 * @param {Constructor} [clazz] - The model constructor being aggregated
 * @param {string} kind - The aggregate kind (for example `count`, `sum`, `distinct`, `avg`, or `groupBy`)
 * @param {string} [attribute] - The aggregated attribute, or `<attribute>` when unknown
 * @param {Object} [options={}] - Hint options
 * @param {boolean} [options.filtered] - Whether the query carries a where filter
 * @param {string} [options.reason] - Why the server-side view path was unavailable
 * @returns {string} The planner hint describing the missing decoration or filter alignment
 * @function manualAggregateViewHint
 * @memberOf module:for-couchdb
 */
export function manualAggregateViewHint(
  clazz: Constructor | undefined,
  kind: string,
  attribute?: string,
  options: { filtered?: boolean; reason?: string } = {}
): string {
  const modelName = clazz?.name ?? "<unknown model>";
  const attributeName = attribute ?? "<attribute>";
  const decorator =
    kind === "groupBy"
      ? "@groupBy({ ... })"
      : kind === "avg"
        ? "@sum() and @count()"
        : `@${kind}(...)`;
  const filterHint = options.filtered
    ? ` Add an equivalent condition to the ${decorator} metadata or constrain the filter to the view leading key attribute.`
    : "";
  const reason = options.reason ? ` (${options.reason})` : "";
  return `CouchDB ${kind} aggregation on "${attributeName}" for ${modelName} could not be served by a server-side view/reduce${reason}.${filterHint} Declare ${decorator} on "${attributeName}" so CouchDB computes the aggregation in the view.`;
}

/**
 * @description Warns once per aggregate shape when a manual document scan is used
 * @summary Builds a deduplication key from the model name, aggregate kind, attribute, reason, and filter state, skips logging when that shape was already reported within the bounded dedup set, and otherwise logs a warning that the aggregate or `groupBy` is falling back to a paginated Mango document scan. The message includes the effective `aggregateMaxDocs` bound and `aggregatePageSize` when supplied, or notes that the guard is disabled for `Infinity`, followed by {@link manualAggregateViewHint}.
 * @param {Constructor} [clazz] - The model constructor being aggregated
 * @param {string} kind - The aggregate kind (for example `count`, `sum`, `distinct`, `avg`, or `groupBy`)
 * @param {string} [attribute] - The aggregated attribute, when known
 * @param {MangoPlannerLog} [log] - Optional logger receiving the warning; no warning is emitted without `log.warn`
 * @param {Object} [options={}] - Warning options
 * @param {string} [options.reason] - Why the server-side view path was unavailable
 * @param {boolean} [options.filtered] - Whether the query carries a where filter
 * @param {number} [options.maxDocs] - The effective document guard; `Infinity` disables it
 * @param {number} [options.pageSize] - The scan page size, when configured
 * @returns {void}
 * @function warnManualAggregateScan
 * @memberOf module:for-couchdb
 */
export function warnManualAggregateScan(
  clazz: Constructor | undefined,
  kind: string,
  attribute: string | undefined,
  log?: MangoPlannerLog,
  options: {
    reason?: string;
    filtered?: boolean;
    maxDocs?: number;
    pageSize?: number;
  } = {}
): void {
  if (!log?.warn) return;
  const key = safeJsonStringify({
    model: clazz?.name ?? null,
    kind,
    attribute: attribute ?? null,
    reason: options.reason ?? null,
    filtered: options.filtered ?? null,
  });
  if (!REPORTED_MANUAL_AGGREGATE.track(key)) return;
  const bound =
    options.maxDocs === undefined
      ? ""
      : options.maxDocs === Infinity
        ? " The document scan guard is disabled."
        : ` The document scan is bounded to ${options.maxDocs} matching documents in pages of ${options.pageSize ?? "auto"}.`;
  const reason = options.reason ? ` (${options.reason})` : "";
  log.warn(
    `Manual CouchDB ${kind} aggregation${attribute ? ` on "${attribute}"` : ""} for ${clazz?.name ?? "<unknown model>"} is falling back to a paginated Mango document scan${reason}.${bound} ${manualAggregateViewHint(clazz, kind, attribute, options)}`
  );
}

/**
 * @description Warns about scan-prone Mango operators in a selector
 * @summary Recursively walks the selector and logs a warning for each operator in the scan-prone set: `$or`, `$regex`, `$nin`, `$not`, `$ne`, and `$nor`. `$in` is not scan-prone because it is treated as equality-like for index scoring. At the top-level `selector` path, warnings are deduplicated per serialized selector shape so the same query shape warns only once per process.
 * @param {unknown} selector - The selector node to inspect
 * @param {MangoPlannerLog} [log] - Optional logger receiving warning messages
 * @param {string} [path="selector"] - Path used in warning messages; only the top-level `selector` path is deduplicated
 * @returns {void}
 * @function warnScanProneMangoOperators
 * @memberOf module:for-couchdb
 */
export function warnScanProneMangoOperators(
  selector: unknown,
  log?: MangoPlannerLog,
  path = "selector"
): void {
  if (!selector || typeof selector !== "object") return;

  if (path === "selector" && log?.warn) {
    const key = safeJsonStringify(redactSelectorShape(selector));
    if (!REPORTED_SCAN_PRONE.track(key)) return;
  }

  if (Array.isArray(selector)) {
    selector.forEach((entry, index) =>
      warnScanProneMangoOperators(entry, log, `${path}[${index}]`)
    );
    return;
  }

  for (const [key, value] of Object.entries(selector as Record<string, unknown>)) {
    if (SCAN_PRONE_OPERATORS.has(key)) {
      log?.warn?.(
        `Mango query contains scan-prone operator ${key} at ${path}. This may bypass or weaken index usage and can produce slow queries.`
      );
    }
    warnScanProneMangoOperators(value, log, `${path}.${key}`);
  }
}

/**
 * @description Ensures a Mango query has a deterministic sort order.
 * @summary Ensures a Mango query has a deterministic sort order.
 * @param {any} query - The query input.
 * @param {any} tieBreaker - The tieBreaker input.
 * @param {any} direction - The direction input.
 * @returns {any} The resulting value.
 */
export function ensureDeterministicSort(
  query: MangoQuery,
  tieBreaker: string,
  direction?: OrderDirection
): void {
  if (!query.sort?.length) return;

  const sortFields = getSortFields(query);
  if (sortFields.includes(tieBreaker)) return;

  const effectiveDirection =
    direction || getSortDirection(query) || OrderDirection.ASC;

  query.sort = [...query.sort, { [tieBreaker]: effectiveDirection }];
}

/**
 * @description Enables execution statistics collection for a Mango query.
 * @summary Enables execution statistics collection for a Mango query.
 * @param {any} query - The query input.
 * @returns {any} The resulting value.
 */
export function enableMangoExecutionStats(query: MangoQuery): void {
  query.execution_stats = true;
}
