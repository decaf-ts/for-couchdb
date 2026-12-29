import {
  Condition,
  GroupOperator,
  OrderDirection,
  ViewKey,
  ViewKind,
} from "@decaf-ts/core";
import { DefaultSeparator } from "@decaf-ts/db-decorators";
import { Metadata } from "@decaf-ts/decoration";
import { Model } from "@decaf-ts/decorator-validation";
import { Constructor } from "@decaf-ts/decoration";
import { CouchDBKeys } from "../constants";
import { CreateIndexRequest } from "../types";
import { generateIndexDoc } from "../utils";
import { Operator } from "@decaf-ts/core";
import {
  CouchDBDesignDoc,
  CouchDBViewDefinition,
  CouchDBViewMetadata,
  CouchDBViewOptions,
  ViewIndexDefinition,
} from "./types";

function toJsLiteral(value: any): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value instanceof RegExp)
    return `new RegExp(${JSON.stringify(value.source)}, ${JSON.stringify(
      value.flags
    )})`;
  return JSON.stringify(value);
}

function conditionToJs(condition: Condition<any>, docVar: string): string {
  const { attr1, operator, comparison } = condition as unknown as {
    attr1: string | Condition<any>;
    operator: Operator | GroupOperator;
    comparison: any;
  };

  if (attr1 instanceof Condition) {
    const left = conditionToJs(attr1, docVar);
    if (operator === Operator.NOT) return `!(${left})`;
    const right = conditionToJs(comparison as Condition<any>, docVar);
    if (operator === GroupOperator.AND) return `(${left} && ${right})`;
    if (operator === GroupOperator.OR) return `(${left} || ${right})`;
    return left;
  }

  const attrExpr = `${docVar}[${JSON.stringify(attr1)}]`;
  switch (operator) {
    case Operator.EQUAL:
      return `${attrExpr} === ${toJsLiteral(comparison)}`;
    case Operator.DIFFERENT:
      return `${attrExpr} !== ${toJsLiteral(comparison)}`;
    case Operator.BIGGER:
      return `${attrExpr} > ${toJsLiteral(comparison)}`;
    case Operator.BIGGER_EQ:
      return `${attrExpr} >= ${toJsLiteral(comparison)}`;
    case Operator.SMALLER:
      return `${attrExpr} < ${toJsLiteral(comparison)}`;
    case Operator.SMALLER_EQ:
      return `${attrExpr} <= ${toJsLiteral(comparison)}`;
    case Operator.IN:
      return `(${toJsLiteral(comparison)}).indexOf(${attrExpr}) !== -1`;
    case Operator.REGEXP: {
      const regex =
        comparison instanceof RegExp
          ? toJsLiteral(comparison)
          : `new RegExp(${JSON.stringify(comparison)})`;
      return `${regex}.test(${attrExpr})`;
    }
    case Operator.NOT:
      return `!(${attrExpr} === ${toJsLiteral(comparison)})`;
    default:
      return "true";
  }
}

function buildAuthGuard(
  auth?: CouchDBViewOptions["auth"],
  docVar = "doc"
): string | undefined {
  if (!auth) return undefined;
  if (typeof auth === "string") return auth;
  const field = auth.field || "roles";
  const roles = auth.roles || [];
  if (!roles.length) return auth.expression;
  const listExpr = `${docVar}[${JSON.stringify(field)}] || []`;
  if ((auth.mode || "any") === "all") {
    return roles
      .map((r) => `${listExpr}.indexOf(${JSON.stringify(r)}) !== -1`)
      .join(" && ");
  }
  return roles
    .map((r) => `${listExpr}.indexOf(${JSON.stringify(r)}) !== -1`)
    .join(" || ");
}

/**
 * @description Normalizes view key fields
 * @summary Resolves the view `key`, `attribute`, and `compositions` metadata into an ordered list of key field names, coerces each field to a string, and removes duplicates while preserving first-occurrence order so view naming, map generation, and view index generation never repeat a key field.
 * @param {ViewKey} [key] - Explicit view key metadata
 * @param {string} [attr] - The decorated attribute when no explicit key is provided
 * @param {string[]} [compositions] - Optional composition fields appended to the attribute
 * @returns {string[]} The deduplicated, ordered key field names
 */
function normalizeKey(
  key?: ViewKey,
  attr?: string,
  compositions?: string[]
): string[] {
  const resolved = !key
    ? attr
      ? [attr, ...(compositions || [])]
      : compositions || []
    : Array.isArray(key)
      ? key
      : [key];
  return Array.from(new Set(resolved.map(String)));
}

/**
 * @description Resolves the key fields emitted by a view metadata definition
 * @summary Normalizes the view's `key`, `attribute`, and `compositions` metadata into the ordered list of key field names using the same resolution as view naming and map generation. When `key` is absent the key is `[attribute, ...compositions]`, a string key becomes a single-element list, and an explicit array key is used as the source list; every field is coerced to a string and duplicate fields are removed while preserving first-occurrence order.
 * @param {Pick<CouchDBViewMetadata, "key" | "attribute" | "compositions">} meta - The view metadata whose key fields are resolved
 * @returns {string[]} The ordered view key field names
 * @function resolveViewKey
 * @memberOf module:for-couchdb
 */
export function resolveViewKey(
  meta: Pick<CouchDBViewMetadata, "key" | "attribute" | "compositions">
): string[] {
  return normalizeKey(meta.key, meta.attribute, meta.compositions).map((key) =>
    String(key)
  );
}

function buildEmitKey(
  key: ViewKey | undefined,
  attr: string,
  compositions?: string[]
): string {
  const keys = normalizeKey(key, attr, compositions);
  if (keys.length === 1) return `doc[${JSON.stringify(keys[0])}]`;
  return `[${keys.map((k) => `doc[${JSON.stringify(k)}]`).join(", ")}]`;
}

function buildEmitValue(
  value: CouchDBViewOptions["value"],
  attr: string
): string {
  if (value === "doc") return "doc";
  if (!value) return `doc[${JSON.stringify(attr)}]`;
  if (Array.isArray(value))
    return `[${value.map((v) => `doc[${JSON.stringify(v)}]`).join(", ")}]`;
  if (typeof value === "string") return `doc[${JSON.stringify(value)}]`;
  return toJsLiteral(value);
}

function defaultReduce(kind: ViewKind): string | undefined {
  switch (kind) {
    case "count":
    case "groupBy":
    case "distinct":
      return "_count";
    case "sum":
      return "_sum";
    case "max":
      return `function (keys, values, rereduce) {\n  var maxVal = null;\n  for (var i = 0; i < values.length; i++) {\n    var val = values[i];\n    if (rereduce && val && typeof val === 'object' && 'value' in val) val = val.value;\n    if (maxVal === null || val > maxVal) maxVal = val;\n  }\n  return maxVal;\n}`;
    case "min":
      return `function (keys, values, rereduce) {\n  var minVal = null;\n  for (var i = 0; i < values.length; i++) {\n    var val = values[i];\n    if (rereduce && val && typeof val === 'object' && 'value' in val) val = val.value;\n    if (minVal === null || val < minVal) minVal = val;\n  }\n  return minVal;\n}`;
    default:
      return undefined;
  }
}

function buildMapFunction(
  tableName: string,
  attr: string,
  meta: CouchDBViewMetadata
): string {
  if (meta.map) {
    if (typeof meta.map === "function") return meta.map.toString();
    return meta.map;
  }

  const guards: string[] = [];
  guards.push(
    `doc[${JSON.stringify(CouchDBKeys.TABLE)}] === ${JSON.stringify(tableName)}`
  );
  if (meta.condition) {
    if (meta.condition instanceof Condition) {
      guards.push(conditionToJs(meta.condition, "doc"));
    } else if (typeof meta.condition === "string") {
      guards.push(meta.condition);
    } else {
      const resolved = Condition.from(meta.condition as any);
      guards.push(conditionToJs(resolved, "doc"));
    }
  }
  if (meta.kind === "count" && meta.value !== undefined) {
    guards.push(`doc[${JSON.stringify(attr)}] === ${toJsLiteral(meta.value)}`);
  }
  const authGuard = buildAuthGuard(meta.auth, "doc");
  if (authGuard) guards.push(authGuard);

  const guard = guards.length ? guards.join(" && ") : "true";
  const emitKey = buildEmitKey(meta.key, attr, meta.compositions);
  const emitValue = buildEmitValue(
    meta.value ?? (meta.returnDocs && meta.kind !== "sum" ? "doc" : undefined),
    attr
  );

  return `function (doc) {\n  if (!(${guard})) return;\n  emit(${emitKey}, ${emitValue});\n}`;
}

function normalizeViewMetadata(
  kind: ViewKind,
  attr: string,
  meta: CouchDBViewMetadata,
  tableName: string
): CouchDBViewDefinition {
  const map = buildMapFunction(tableName, attr, meta);
  const reduce = meta.reduce
    ? typeof meta.reduce === "function"
      ? meta.reduce.toString()
      : meta.reduce
    : defaultReduce(kind);
  return { map, reduce };
}

/**
 * @description Generates the canonical CouchDB view name for a model view.
 * @summary Generates the canonical CouchDB view name for a model view.
 * @param {any} tableName - The tableName input.
 * @param {any} attr - The attr input.
 * @param {any} kind - The kind input.
 * @param {any} meta - The meta input.
 * @param {any} separator - The separator input.
 * @returns {any} The resulting value.
 */
export function generateViewName(
  tableName: string,
  attr: string,
  kind: ViewKind,
  meta: CouchDBViewMetadata,
  separator = DefaultSeparator
): string {
  if (meta.name) return meta.name;
  const parts = [tableName, attr, kind, "view"];
  return parts.join(separator).replace(/\s+/g, "_");
}

/**
 * @description Generates the design document name for a model's views.
 * @summary Generates the design document name for a model's views.
 * @param {any} tableName - The tableName input.
 * @param {any} viewName - The viewName input.
 * @param {any} separator - The separator input.
 * @returns {any} The resulting value.
 */
export function generateDesignDocName(
  tableName: string,
  viewName: string,
  separator = DefaultSeparator
): string {
  return [tableName, viewName, CouchDBKeys.DDOC].join(separator);
}

/**
 * @description Finds view metadata for a model section and view name.
 * @summary Finds view metadata for a model section and view name.
 * @param {any} model - The model input.
 * @param {any} kind - The kind input.
 * @param {any} attribute - The attribute input.
 * @returns {any} The resulting value.
 */
export function findViewMetadata<M extends Model>(
  model: Constructor<M>,
  kind: ViewKind,
  attribute?: string
): CouchDBViewMetadata[] {
  const viewKeyMap: Record<ViewKind, Operator> = {
    view: Operator.VIEW,
    groupBy: Operator.GROUP_BY,
    count: Operator.COUNT,
    sum: Operator.SUM,
    max: Operator.MAX,
    min: Operator.MIN,
    distinct: Operator.DISTINCT,
  };
  const key = viewKeyMap[kind];
  if (!key) return [];
  const meta = Metadata.get(model, key) || {};
  return Object.entries(meta as Record<string, any>).flatMap(([attr, entries]) => {
    if (!entries || typeof entries !== "object") return [];
    return Object.values(entries as Record<string, any>)
      .map((entry) => ({
        ...(entry as CouchDBViewMetadata),
        kind,
        attribute: (entry as CouchDBViewMetadata).attribute || attr,
      }))
      .filter((entry) => !attribute || entry.attribute === attribute);
  });
}

/**
 * @description Collects all view metadata declared on a model constructor.
 * @summary Collects all view metadata declared on a model constructor.
 * @param {any} model - The model input.
 * @param {any} key - The key input.
 * @param {any} kind - The kind input.
 * @returns {any} The resulting value.
 */
export function collectViewMetadata(
  model: Constructor<Model>,
  key: Operator,
  kind: ViewKind
): CouchDBViewMetadata[] {
  const meta = Metadata.get(model, key) || {};
  return Object.entries(meta as Record<string, any>).flatMap(
    ([attr, entries]) => {
      if (!entries || typeof entries !== "object") return [];
      return Object.values(entries as Record<string, any>).map((entry) => {
        const value = entry as CouchDBViewMetadata;
        return {
          ...value,
          kind,
          attribute: value.attribute || attr,
        } as CouchDBViewMetadata;
      });
    }
  );
}

/**
 * @description Generates CouchDB design documents from model view metadata
 * @summary Collects the view, group-by, count, sum, max, min, and distinct metadata declared on each supplied model and groups the resulting views by design-document identifier. Each view uses its declared name or a generated name and is normalized into a JavaScript `map` with an optional `reduce`; views that name the same design document are merged into one document. The function is silent and writes nothing to the console or stdout.
 * @template M - The model type that extends `Model`
 * @param {Array<Constructor<M>>} models - Model constructors whose view metadata should be collected
 * @returns {CouchDBDesignDoc[]} The generated CouchDB design documents, one per distinct design-document identifier
 * @function generateViews
 * @memberOf module:for-couchdb
 */
export function generateViews<M extends Model>(
  models: Constructor<M>[]
): CouchDBDesignDoc[] {
  const viewDocs: Record<string, CouchDBDesignDoc> = {};

  const viewKeys: [any, ViewKind][] = [
    [CouchDBKeys.VIEW, "view"],
    [Operator.GROUP_BY, "groupBy"],
    [Operator.COUNT, "count"],
    [Operator.SUM, "sum"],
    [Operator.MAX, "max"],
    [Operator.MIN, "min"],
    [Operator.DISTINCT, "distinct"],
  ];

  models.forEach((m) => {
    const tableName = Model.tableName(m);
    const metas = viewKeys.flatMap(([key, kind]) =>
      collectViewMetadata(m, key, kind)
    );

    metas.forEach((meta) => {
      const attr = meta.attribute;
      const viewName = generateViewName(tableName, attr, meta.kind, meta);
      const ddocName = meta.ddoc || generateDesignDocName(tableName, viewName);
      const ddocId = `_design/${ddocName}`;

      const viewDef = normalizeViewMetadata(meta.kind, attr, meta, tableName);
      if (!viewDocs[ddocId]) {
        viewDocs[ddocId] = {
          _id: ddocId,
          language: "javascript",
          views: {},
        };
      }
      viewDocs[ddocId].views[viewName] = viewDef;
    });
  });

  return Object.values(viewDocs);
}

/**
 * @description Generates view index declarations for the provided models.
 * @summary Generates view index declarations for the provided models.
 * @param {any} models - The models input.
 * @returns {any} The resulting value.
 */
export function generateViewIndexes<M extends Model>(
  models: Constructor<M>[]
): CreateIndexRequest[] {
  const indexes: Record<string, CreateIndexRequest> = {};

  const viewKeys: [any, ViewKind][] = [
    [CouchDBKeys.VIEW, "view"],
    [Operator.GROUP_BY, "groupBy"],
    [Operator.COUNT, "count"],
    [Operator.SUM, "sum"],
    [Operator.MAX, "max"],
    [Operator.MIN, "min"],
    [Operator.DISTINCT, "distinct"],
  ];

  models.forEach((m) => {
    const tableName = Model.tableName(m);
    const metas = viewKeys.flatMap(([key, kind]) =>
      collectViewMetadata(m, key, kind)
    );

    metas.forEach((meta) => {
      const key = normalizeKey(meta.key, meta.attribute, meta.compositions);
      if (!key.length) return;
      const attribute = key[0];
      const compositions = key.slice(1);
      const directions = meta.directions || [
        OrderDirection.ASC,
        OrderDirection.DSC,
      ];

      const baseIndex = generateIndexDoc(attribute, tableName, compositions);
      indexes[baseIndex.name || ""] = baseIndex;

      directions.forEach((direction) => {
        const dirIndex = generateIndexDoc(
          attribute,
          tableName,
          compositions,
          direction
        );
        indexes[dirIndex.name || ""] = dirIndex;
      });
    });
  });

  return Object.values(indexes);
}

/**
 * @description Builds the definition of a view index from its metadata.
 * @summary Builds the definition of a view index from its metadata.
 * @param {any} meta - The meta input.
 * @returns {any} The resulting value.
 */
export function viewIndexDefinition(
  meta: CouchDBViewMetadata
): ViewIndexDefinition {
  const key = normalizeKey(meta.key, meta.attribute);
  return {
    attribute: key[0],
    compositions: key.slice(1).concat(meta.compositions || []),
    directions: meta.directions,
  };
}
