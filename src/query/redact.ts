import { MangoQuery } from "../types";

/**
 * @description Default capacity for bounded warning deduplication sets
 * @summary Maximum number of distinct warning keys retained by {@link BoundedWarningDedupSet} when no explicit limit is supplied. Once the set is full, inserting a new key evicts the least-recently-added key so memory stays bounded.
 * @const MAX_WARNING_DEDUP_KEYS
 * @type {number}
 * @memberOf module:for-couchdb
 */
export const MAX_WARNING_DEDUP_KEYS = 1000;

/**
 * @description Maximum nesting depth preserved by selector shape redaction
 * @summary Selector values nested deeper than this limit are replaced with the `<max-depth>` placeholder.
 * @const MAX_SHAPE_DEPTH
 * @type {number}
 */
const MAX_SHAPE_DEPTH = 32;

/**
 * @description Maximum number of selector nodes visited during shape redaction
 * @summary Once more than this many nodes have been visited, remaining values are replaced with the `<truncated>` placeholder.
 * @const MAX_SHAPE_NODES
 * @type {number}
 */
const MAX_SHAPE_NODES = 4096;

/**
 * @description Structural shape of a redacted Mango selector value
 * @summary Preserves object keys and array structure while replacing literal values, dates, regular expressions, and unsupported values with descriptive placeholder strings. Warnings and deduplication keys built from this shape therefore remain stable across different literal values with the same query structure.
 * @typedef {(string|string[]|Object)} RedactedSelectorShape
 * @memberOf module:for-couchdb
 */
export type RedactedSelectorShape =
  | string
  | RedactedSelectorShape[]
  | { [key: string]: RedactedSelectorShape };

/**
 * @description Redacted query details logged alongside a Mango warning
 * @summary Shape of the query metadata attached to CouchDB, Nano, and Pouch warning logs. The selector is reduced to a {@link RedactedSelectorShape} so literal values are never logged; the remaining fields are forwarded from the Mango query when present.
 * @typedef {Object} RedactedMangoWarningDetails
 * @property {string} warning - The warning message returned by the server
 * @property {RedactedSelectorShape} selector - The redacted selector shape
 * @property {unknown} sort - The query sort specification, when present
 * @property {unknown} use_index - The query `use_index` hint, when present
 * @property {unknown} fields - The requested projection fields, when present
 * @property {unknown} limit - The query limit, when present
 * @property {unknown} skip - The query skip offset, when present
 * @memberOf module:for-couchdb
 */
export type RedactedMangoWarningDetails = {
  warning: string;
  selector: RedactedSelectorShape;
  sort: unknown;
  use_index: unknown;
  fields: unknown;
  limit: unknown;
  skip: unknown;
};

/**
 * @description Bounded set that deduplicates warning keys while capping memory use
 * @summary Tracks recently seen warning keys up to a fixed capacity. Re-adding an existing key refreshes its recency, and adding a new key evicts the oldest key when the limit is exceeded, so query-shape warnings can be logged once without unbounded memory growth.
 * @param {number} [limit=MAX_WARNING_DEDUP_KEYS] - Maximum number of keys retained; non-finite values or values below `1` clamp to `1`
 * @class BoundedWarningDedupSet
 * @example
 * const seen = new BoundedWarningDedupSet(2);
 * seen.track("a"); // true (first sighting)
 * seen.track("a"); // false (duplicate, recency refreshed)
 */
export class BoundedWarningDedupSet {
  private readonly keys = new Set<string>();
  private readonly limit: number;

  constructor(limit: number = MAX_WARNING_DEDUP_KEYS) {
    this.limit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
  }

  /**
   * @description Number of keys currently retained
   * @summary Returns the current size of the bounded set.
   * @returns {number} The number of retained keys
   */
  get size(): number {
    return this.keys.size;
  }

  /**
   * @description Reports whether a key is currently retained
   * @summary Checks membership without changing recency or eviction order.
   * @param {string} key - The warning key to look up
   * @returns {boolean} `true` when the key is present
   */
  has(key: string): boolean {
    return this.keys.has(key);
  }

  /**
   * @description Inserts or refreshes a key while enforcing the size bound
   * @summary Removes an existing key before re-inserting it so recency reflects the latest add, then evicts the oldest retained keys until the set size is at most the configured limit.
   * @param {string} key - The warning key to insert or refresh
   * @returns {void}
   */
  add(key: string): void {
    if (this.keys.has(key)) {
      this.keys.delete(key);
    }
    this.keys.add(key);
    while (this.keys.size > this.limit) {
      const oldest = this.keys.values().next().value;
      if (oldest === undefined) break;
      this.keys.delete(oldest);
    }
  }

  /**
   * @description Records a key and reports whether it is newly seen
   * @summary Refreshes the key's recency and returns `true` when the key was not present before this call, or `false` when it was already retained.
   * @param {string} key - The warning key to track
   * @returns {boolean} `true` for the first sighting, `false` for a duplicate
   */
  track(key: string): boolean {
    if (this.keys.has(key)) {
      this.add(key);
      return false;
    }
    this.add(key);
    return true;
  }

  /**
   * @description Removes every retained key
   * @summary Empties the bounded set without changing its configured limit.
   * @returns {void}
   */
  clear(): void {
    this.keys.clear();
  }
}

/**
 * @description Safely serializes a value to JSON
 * @summary Serializes the value with `JSON.stringify`, replacing bigint entries with the `"<bigint>"` placeholder and returning `"<unserializable>"` when serialization throws, for example on circular structures. Returns `"undefined"` when `JSON.stringify` yields `undefined`.
 * @param {unknown} value - The value to serialize
 * @param {number} [space] - Optional indentation width forwarded to `JSON.stringify`
 * @returns {string} The serialized JSON or a safe placeholder string
 * @function safeJsonStringify
 * @memberOf module:for-couchdb
 */
export function safeJsonStringify(value: unknown, space?: number): string {
  try {
    return (
      JSON.stringify(
        value,
        (_key, entry) => (typeof entry === "bigint" ? "<bigint>" : entry),
        space
      ) ?? "undefined"
    );
  } catch {
    return "<unserializable>";
  }
}

/**
 * @description Builds a value-free structural shape of a Mango selector
 * @summary Recursively replaces scalar literals, dates, regular expressions, and unsupported values with descriptive placeholder strings while preserving object keys and array structure, so warning logs and deduplication keys never expose user values. Circular references, excessive depth, oversized input, and serialization failures produce explicit placeholder strings.
 * @param {unknown} selector - The selector or value to redact
 * @returns {RedactedSelectorShape} A structural shape with literal values replaced by placeholders
 * @function redactSelectorShape
 * @memberOf module:for-couchdb
 */
export function redactSelectorShape(selector: unknown): RedactedSelectorShape {
  const ancestors = new WeakSet<object>();
  let nodes = 0;

  const visit = (value: unknown, depth: number): RedactedSelectorShape => {
    nodes += 1;
    if (nodes > MAX_SHAPE_NODES) return "<truncated>";
    if (depth > MAX_SHAPE_DEPTH) return "<max-depth>";
    if (value === null) return "<null>";

    const type = typeof value;
    if (type === "undefined") return "<undefined>";
    if (type === "string") return "<string>";
    if (type === "number") return "<number>";
    if (type === "boolean") return "<boolean>";
    if (type === "bigint") return "<bigint>";
    if (type === "symbol") return "<symbol>";
    if (type === "function") return "<function>";
    if (type !== "object") return "<unknown>";

    if (value instanceof Date) return "<date>";
    if (value instanceof RegExp) return "<regexp>";

    if (ancestors.has(value as object)) return "<circular>";
    ancestors.add(value as object);
    try {
      if (Array.isArray(value)) {
        return value.map((entry) => visit(entry, depth + 1));
      }
      const out: { [key: string]: RedactedSelectorShape } = {};
      for (const [key, entry] of Object.entries(
        value as Record<string, unknown>
      )) {
        out[key] = visit(entry, depth + 1);
      }
      return out;
    } catch {
      return "<unserializable>";
    } finally {
      ancestors.delete(value as object);
    }
  };

  return visit(selector, 0);
}

/**
 * @description Builds redacted warning details and a deduplication key for a Mango query
 * @summary Assembles the Mango query fields relevant to a warning (`warning`, redacted `selector`, `sort`, `use_index`, `fields`, `limit`, and `skip`) and returns the details alongside a serialized key produced with {@link safeJsonStringify}. Because the selector is reduced to its structural shape, the key deduplicates by query shape rather than literal values and contains no user data.
 * @param {MangoQuery} [query] - The Mango query associated with the warning; missing fields are tolerated
 * @param {string} warning - The warning message emitted by CouchDB, Nano, or Pouch
 * @returns {{ details: RedactedMangoWarningDetails, key: string }} The redacted details and their stable serialized key
 * @function buildRedactedMangoWarningDetails
 * @memberOf module:for-couchdb
 */
export function buildRedactedMangoWarningDetails(
  query: MangoQuery | undefined,
  warning: string
): { details: RedactedMangoWarningDetails; key: string } {
  const details: RedactedMangoWarningDetails = {
    warning,
    selector: redactSelectorShape(query?.selector),
    sort: query?.sort,
    use_index: query?.use_index,
    fields: query?.fields,
    limit: query?.limit,
    skip: query?.skip,
  };

  return { details, key: safeJsonStringify(details) };
}
