import {
  IndexMetadata,
  OrderDirection,
  PersistenceKeys,
  defaultQueryAttributes as modelDefaultQueryAttributes,
  indexes as modelIndexesOf,
  tableName as tableNameOfModel,
} from "@decaf-ts/core";
import { CouchDBKeys } from "../constants";
import { DefaultSeparator } from "@decaf-ts/db-decorators";
import { Model } from "@decaf-ts/decorator-validation";
import { CouchDBOperator } from "../query/constants";
import { CreateIndexRequest } from "../types";
import { Constructor } from "@decaf-ts/decoration";
import { generateViewIndexes } from "../views";
import { IndexError } from "../errors/IndexError";

/**
 * @description Generates a name for a CouchDB index
 * @summary Creates a standardized name for a CouchDB index by combining name parts, compositions, and direction
 * @param {string[]} name - Array of name parts for the index
 * @param {OrderDirection} [direction] - Optional sort direction for the index
 * @param {string[]} [compositions] - Optional additional attributes to include in the index name
 * @param {string} [separator=DefaultSeparator] - The separator to use between parts of the index name
 * @return {string} The generated index name
 * @memberOf module:for-couchdb
 */
export function generateIndexName(
  name: string[],
  direction?: OrderDirection,
  compositions?: string[],
  separator = DefaultSeparator
): string {
  return [
    ...name.map((n) => (n === CouchDBKeys.TABLE ? "table" : n)),
    ...(compositions || []),
    ...(direction ? [direction] : []),
    CouchDBKeys.INDEX,
  ].join(separator);
}

/**
 * @description Generates a model-scoped CouchDB index name
 * @summary Combines the table name, indexed field, optional composition fields, optional direction, and the index suffix into one separator-joined index name.
 * @param {string} tableName - The model table name
 * @param {string} fieldKey - The indexed attribute
 * @param {string[]} [compositions=[]] - Optional additional fields in the index composition
 * @param {OrderDirection} [direction] - Optional sort direction suffix
 * @param {string} [separator=DefaultSeparator] - Separator placed between name parts
 * @returns {string} The generated index name
 * @function generateModelIndexName
 * @memberOf module:for-couchdb
 */
export function generateModelIndexName(
  tableName: string,
  fieldKey: string,
  compositions: string[] = [],
  direction?: OrderDirection,
  separator = DefaultSeparator
): string {
  return [
    tableName,
    fieldKey,
    ...compositions,
    ...(direction ? [direction] : []),
    PersistenceKeys.INDEX,
  ].join(separator);
}

/**
 * @description Describes a repeated field inside a generated CouchDB index
 * @summary Identifies the generated index, the repeated field, and the complete field list in which the repetition was detected.
 * @typedef GeneratedIndexDuplicateIssue
 * @property {string} index - The generated index name, design document name, or `<unnamed>` when both are missing
 * @property {string} field - The field that appears more than once in the index field list
 * @property {string[]} fields - The complete field list in which the duplicate was detected
 * @memberOf module:for-couchdb
 */
export type GeneratedIndexDuplicateIssue = {
  index: string;
  field: string;
  fields: string[];
};

/**
 * @description Extracts the field name from a generated index field entry
 * @summary Accepts either a plain string field name or a single-key sort object such as `{ createdAt: "asc" }`, returning the first key. Returns `undefined` for unsupported entries or empty objects.
 * @param {unknown} entry - A generated index field entry to resolve
 * @returns {string | undefined} The field name when one can be resolved, `undefined` otherwise
 */
function indexFieldName(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const keys = Object.keys(entry as Record<string, unknown>);
    return keys.length ? keys[0] : undefined;
  }
  return undefined;
}

/**
 * @description Finds generated CouchDB indexes with duplicate fields
 * @summary Scans each generated index field list, accepting both string entries and single-key sort objects, and reports every field that appears more than once within the same index. Indexes without a `fields` array are skipped.
 * @param {Array<CreateIndexRequest>} indexes - Generated index declarations to inspect
 * @returns {GeneratedIndexDuplicateIssue[]} One issue per repeated field, or an empty array when all indexes are valid
 * @function findGeneratedIndexIssues
 * @memberOf module:for-couchdb
 */
export function findGeneratedIndexIssues(
  indexes: CreateIndexRequest[]
): GeneratedIndexDuplicateIssue[] {
  const issues: GeneratedIndexDuplicateIssue[] = [];
  indexes.forEach((index) => {
    const rawFields = (index?.index as any)?.fields;
    if (!Array.isArray(rawFields)) return;
    const fields = rawFields
      .map(indexFieldName)
      .filter((field): field is string => !!field);
    const seen = new Set<string>();
    fields.forEach((field) => {
      if (seen.has(field)) {
        issues.push({
          index: index.name ?? index.ddoc ?? "<unnamed>",
          field,
          fields,
        });
      }
      seen.add(field);
    });
  });
  return issues;
}

/**
 * @description Validates generated CouchDB indexes for duplicate fields
 * @summary Calls {@link findGeneratedIndexIssues} and throws an {@link IndexError} listing each offending index and repeated field when any duplicate is found; returns normally when the declarations are valid.
 * @param {Array<CreateIndexRequest>} indexes - Generated index declarations to validate
 * @returns {void}
 * @throws {IndexError} When one or more generated indexes repeat a field
 * @function validateGeneratedIndexes
 * @memberOf module:for-couchdb
 */
export function validateGeneratedIndexes(
  indexes: CreateIndexRequest[]
): void {
  const issues = findGeneratedIndexIssues(indexes);
  if (!issues.length) return;
  const details = issues
    .map(
      (issue) =>
        `${issue.index} repeats field "${issue.field}" in [${issue.fields.join(", ")}]`
    )
    .join("; ");
  throw new IndexError(`Generated CouchDB indexes have duplicate fields: ${details}`);
}

/**
 * @description Generates CouchDB index configurations for models
 * @summary Creates a set of CouchDB index configurations based on the metadata of the provided models and validates them with {@link validateGeneratedIndexes} before returning, so a composition that repeats the index's own field or duplicates another entry fails fast instead of producing an invalid index declaration.
 * @template M - The model type that extends Model
 * @param {Array<Constructor<M>>} models - Array of model constructors to generate indexes for
 * @return {CreateIndexRequest[]} Array of CouchDB index configurations
 * @throws {IndexError} When a generated index repeats a field
 * @function generateIndexes
 * @memberOf module:for-couchdb
 * @mermaid
 * sequenceDiagram
 *   participant Caller
 *   participant generateIndexes
 *   participant generateIndexName
 *   participant Repository
 *
 *   Caller->>generateIndexes: models
 *
 *   Note over generateIndexes: Create base table index
 *   generateIndexes->>generateIndexName: [CouchDBKeys.TABLE]
 *   generateIndexName-->>generateIndexes: tableName
 *   generateIndexes->>generateIndexes: Create table index config
 *
 *   loop For each model
 *     generateIndexes->>Repository: Get indexes metadata
 *     Repository-->>generateIndexes: index metadata
 *
 *     loop For each index in metadata
 *       Note over generateIndexes: Extract index properties
 *       generateIndexes->>Repository: Get table name
 *       Repository-->>generateIndexes: tableName
 *
 *       Note over generateIndexes: Define nested generate function
 *
 *       generateIndexes->>generateIndexes: Call generate() for default order
 *       Note over generateIndexes: Create index name and config
 *
 *       alt Has directions
 *         loop For each direction
 *           generateIndexes->>generateIndexes: Call generate(direction)
 *           Note over generateIndexes: Create ordered index config
 *         end
 *       end
 *     end
 *   end
 *
 *   generateIndexes-->>Caller: Array of index configurations
 */
export function generateIndexes<M extends Model>(
  models: Constructor<M>[]
): CreateIndexRequest[] {
  const tableName = generateIndexName([CouchDBKeys.TABLE]);
  const indexes: Record<string, CreateIndexRequest> = {};
  indexes[tableName] = {
    index: {
      fields: [CouchDBKeys.TABLE],
    },
    name: tableName,
    ddoc: tableName,
    type: "json",
  };

  models.forEach((m) => {
    const modelTableName = tableNameOfModel(m);
    let defaultQueryAttrs: string[];
    try {
      defaultQueryAttrs = modelDefaultQueryAttributes(m);
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
    } catch (err) {
      defaultQueryAttrs = [];
    }
    defaultQueryAttrs.forEach((attr) => {
      const baseName = generateIndexName([
        modelTableName,
        attr,
        "defaultQuery",
      ]);
      const defaultFilter: Record<string, any> = {
        [CouchDBKeys.TABLE]: {
          [CouchDBOperator.EQUAL]: modelTableName,
        },
      };
      indexes[baseName] = {
        index: {
          fields: [CouchDBKeys.TABLE, attr],
        },
        name: baseName,
        ddoc: baseName,
        type: "json",
      };
      indexes[baseName].index.partial_filter_selector = defaultFilter;

      [OrderDirection.ASC, OrderDirection.DSC].forEach((direction) => {
        const sortedName = generateIndexName(
          [modelTableName, attr, "defaultQuery"],
          direction
        );
        indexes[sortedName] = {
          index: {
            fields: [
              {
                [CouchDBKeys.TABLE]: direction,
              },
              {
                [attr]: direction,
              },
            ],
          },
          name: sortedName,
          ddoc: sortedName,
          type: "json",
        };
      });
    });

    const ind: Record<string, IndexMetadata> = modelIndexesOf(m);
    Object.entries(ind).forEach(([key, value]) => {
      const metadataEntries: [string, IndexMetadata][] = [];
      Object.entries(value || {}).forEach(([, metadataValue]) => {
        if (!metadataValue) return;
        const candidate = metadataValue as IndexMetadata;
        if (
          candidate.directions !== undefined ||
          candidate.compositions !== undefined
        ) {
          metadataEntries.push([key, candidate]);
          return;
        }
        if (
          typeof metadataValue === "object" &&
          !Array.isArray(metadataValue)
        ) {
          const nested = metadataValue as Record<string, IndexMetadata>;
          Object.entries(nested).forEach(([field, meta]) => {
            if (meta) metadataEntries.push([field, meta]);
          });
        }
      });

      metadataEntries.forEach(([fieldKey, meta]) => {
        if (!meta) return;
        // eslint-disable-next-line prefer-const
        let { directions, compositions } = meta as any;
        compositions = compositions || [];
        const fieldKeys = [fieldKey, ...(compositions as string[])];

        const tableFilter: Record<string, any> = {
          [CouchDBKeys.TABLE]: {
            [CouchDBOperator.EQUAL]: modelTableName,
          },
        };

        function generate(sort?: OrderDirection, suffix?: string) {
          const name = generateModelIndexName(
            modelTableName,
            fieldKey,
            compositions as string[],
            suffix as OrderDirection | undefined
          );

          const baseFields = [CouchDBKeys.TABLE, ...fieldKeys];
          const fields = sort
            ? [
                {
                  [CouchDBKeys.TABLE]: sort,
                },
                ...fieldKeys.map((sortField) => ({
                  [sortField]: sort,
                })),
              ]
            : baseFields;

          indexes[name] = {
            index: {
              fields,
            },
            name,
            ddoc: name,
            type: "json",
          };
          if (!sort) {
            indexes[name].index.partial_filter_selector = tableFilter;
          }
        }

        generate();
        const normalizedDirections = Array.from(
          new Set(
            (directions || [OrderDirection.ASC]).map(
              (dir: OrderDirection | string) => String(dir).toLowerCase()
            )
          )
        );

        const validDirections = normalizedDirections.filter(
          (dir): dir is OrderDirection =>
            dir === OrderDirection.ASC || dir === OrderDirection.DSC
        );

        validDirections.forEach((direction) => {
          generate(direction, direction);
        });
      });
    });
  });

  generateViewIndexes(models).forEach((index) => {
    if (!index.name) return;
    indexes[index.name] = index;
  });

  const generated = Object.values(indexes);
  validateGeneratedIndexes(generated);
  return generated;
}
