import { describeValue, isPlainObject } from "./analyze.js";
import { SchemaError, SchemaMismatchError } from "./errors.js";
import { quoteIdentifier } from "./identifiers.js";
import { buildShapes, rootShape, type ShapeNode, type TableShape } from "./shape.js";
import {
  assertColumnType,
  baseType,
  INT4_MAX,
  INT4_MIN,
  INT8_MAX,
  INT8_MIN,
  isArrayType,
  stringFormat,
} from "./sqltypes.js";
import type { Collections, Column, ScalarType, Schema, Statement } from "./types.js";
import { uuidv7 } from "./uuid.js";

export interface LoadOptions {
  /**
   * `"insert"` adds rows and fails on a duplicate key. `"upsert"` replaces documents that already exist:
   * the row is updated in place and its nested rows are rebuilt. Collections without an identifier of
   * their own are always inserted. Default `"insert"`.
   */
  mode?: "insert" | "upsert";
  /** Rows sent per statement. Default `1000`. */
  batchSize?: number;
  /** What to do with a document field the schema has no place for. Default `"error"`, so nothing is dropped silently. */
  unknownFields?: "error" | "ignore";
  /** Source of generated row keys. Defaults to time-ordered UUIDs. */
  generateId?: () => string;
}

type Row = Record<string, unknown>;

/** PostgreSQL text holds neither NUL nor half of a surrogate pair. */
const UNSTORABLE_TEXT = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

interface Nested {
  shape: TableShape;
  elements: readonly unknown[];
  location: string;
}

function isNullish(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "number") return !Number.isFinite(value);
  if (value instanceof Date) return Number.isNaN(value.getTime());
  return typeof value === "function" || typeof value === "symbol";
}

function preview(value: unknown): string {
  if (typeof value === "string") {
    return ` (${JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value)})`;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return ` (${String(value)})`;
  return "";
}

function mismatch(where: string, type: string, value: unknown): SchemaMismatchError {
  return new SchemaMismatchError(where, `expected ${type}, got ${describeValue(value)}${preview(value)}`);
}

/** Checks one scalar against its column type and returns the JSON value PostgreSQL will read it from. */
function encodeScalar(type: ScalarType, value: unknown, where: string): unknown {
  switch (type) {
    case "boolean":
      if (typeof value === "boolean") return value;
      break;
    case "integer":
      if (typeof value === "number" && Number.isInteger(value) && value >= INT4_MIN && value <= INT4_MAX) return value;
      if (typeof value === "bigint" && value >= BigInt(INT4_MIN) && value <= BigInt(INT4_MAX)) return Number(value);
      break;
    case "bigint":
      if (typeof value === "number" && Number.isSafeInteger(value)) return value;
      if (typeof value === "bigint" && value >= INT8_MIN && value <= INT8_MAX) return value.toString();
      break;
    case "numeric":
      if (typeof value === "number") return value;
      if (typeof value === "bigint") return value.toString();
      break;
    case "double precision":
      if (typeof value === "number") return value;
      if (typeof value === "bigint" && Number.isSafeInteger(Number(value))) return Number(value);
      break;
    case "text":
      if (typeof value === "string") {
        if (UNSTORABLE_TEXT.test(value)) {
          throw new SchemaMismatchError(where, "text cannot contain a NUL character or an unpaired surrogate");
        }
        return value;
      }
      break;
    case "uuid":
    case "date":
    case "timestamp":
      if (typeof value === "string" && stringFormat(value) === type) return value;
      break;
    case "timestamptz":
      if (value instanceof Date) return value.toISOString();
      if (typeof value === "string" && stringFormat(value) === type) return value;
      break;
    case "jsonb":
      return value;
  }
  throw mismatch(where, type, value);
}

function encode(column: Column, value: unknown, where: string): unknown {
  if (isNullish(value)) {
    if (!column.nullable) {
      throw new SchemaMismatchError(where, `a value is required (column "${column.name}" is NOT NULL)`);
    }
    return null;
  }
  if (column.type === "jsonb") return value;
  if (isArrayType(column.type)) {
    if (!Array.isArray(value)) throw mismatch(where, column.type, value);
    const element = baseType(column.type);
    return value.map((item: unknown, index) =>
      isNullish(item) ? null : encodeScalar(element, item, `${where}[${index}]`),
    );
  }
  return encodeScalar(baseType(column.type), value, where);
}

function own(object: Record<string, unknown> | undefined, key: string): unknown {
  return object !== undefined && Object.hasOwn(object, key) ? object[key] : undefined;
}

function serialise(rows: readonly unknown[]): string {
  return JSON.stringify(rows, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value));
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += size) result.push(items.slice(start, start + size));
  return result;
}

function insertText(shape: TableShape, upsert: boolean): string {
  const table = shape.table;
  const names = table.columns.map((column) => quoteIdentifier(column.name));
  const record = table.columns.map((column) => {
    assertColumnType(column.type);
    return `${quoteIdentifier(column.name)} ${column.type}`;
  });
  let text =
    `INSERT INTO ${quoteIdentifier(table.name)} (${names.join(", ")})\n` +
    `SELECT ${names.map((name) => `r.${name}`).join(", ")}\n` +
    `FROM jsonb_to_recordset($1::text::jsonb) AS r(${record.join(", ")})`;
  if (upsert) {
    const key = quoteIdentifier(table.primaryKey);
    const others = names.filter((name) => name !== key);
    text +=
      others.length > 0
        ? `\nON CONFLICT (${key}) DO UPDATE SET ${others.map((name) => `${name} = EXCLUDED.${name}`).join(", ")}`
        : `\nON CONFLICT (${key}) DO NOTHING`;
  }
  return text;
}

function deleteText(shape: TableShape, parent: Column): string {
  assertColumnType(parent.type);
  return (
    `DELETE FROM ${quoteIdentifier(shape.table.name)}\n` +
    `WHERE ${quoteIdentifier(parent.name)} IN (SELECT r.k FROM jsonb_to_recordset($1::text::jsonb) AS r(k ${parent.type}))`
  );
}

/**
 * Turns documents into the statements that store them.
 *
 * Each statement carries its rows as one JSON parameter that PostgreSQL unpacks and types itself
 * (`jsonb_to_recordset`), so the result works unchanged with any driver and has no parameter-count limit.
 * Statements are ordered so referenced rows exist first. Run them in one transaction.
 *
 * Documents are checked against the schema before anything is returned: a value that does not fit throws
 * {@link SchemaMismatchError} naming its location, instead of failing halfway through a load.
 */
export function toInserts(schema: Schema, collections: Collections, options: LoadOptions = {}): Statement[] {
  const mode = options.mode ?? "insert";
  const batchSize = options.batchSize ?? 1000;
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new TypeError("batchSize must be a positive integer");
  const strict = (options.unknownFields ?? "error") === "error";
  const generateId = options.generateId ?? uuidv7;

  const shapes = buildShapes(schema);
  const rows = new Map<string, Row[]>();
  const upserted = new Set<string>();

  const fill = (
    fields: Map<string, ShapeNode>,
    object: Record<string, unknown> | undefined,
    row: Row,
    location: string,
    nested: Nested[],
  ): void => {
    if (object && strict) {
      for (const key of Object.keys(object)) {
        if (!fields.has(key) && object[key] !== undefined) {
          throw new SchemaMismatchError(`${location}.${key}`, "this field is not in the schema");
        }
      }
    }
    for (const [key, node] of fields) {
      const value = own(object, key);
      const where = `${location}.${key}`;
      if (node.kind === "column") {
        row[node.column.name] = encode(node.column, value, where);
      } else if (node.kind === "object") {
        if (value === null || value === undefined) fill(node.fields, undefined, row, where, nested);
        else if (isPlainObject(value)) fill(node.fields, value, row, where, nested);
        else throw mismatch(where, "an object", value);
      } else if (value !== null && value !== undefined) {
        if (!Array.isArray(value)) throw mismatch(where, "an array of objects", value);
        nested.push({ shape: node.shape, elements: value, location: where });
      }
    }
  };

  const addRow = (
    shape: TableShape,
    document: Record<string, unknown>,
    location: string,
    parentKey?: unknown,
    position?: number,
  ): void => {
    const row = Object.create(null) as Row;
    if (shape.key.kind === "key") row[shape.key.name] = generateId();
    if (shape.parent && shape.position) {
      row[shape.parent.name] = parentKey;
      row[shape.position.name] = position;
    }
    const nested: Nested[] = [];
    fill(shape.fields, document, row, location, nested);

    let list = rows.get(shape.table.name);
    if (!list) {
      list = [];
      rows.set(shape.table.name, list);
    }
    list.push(row);

    const key = row[shape.key.name];
    for (const child of nested) {
      child.elements.forEach((element, index) => {
        const where = `${child.location}[${index}]`;
        if (!isPlainObject(element)) throw mismatch(where, "an object", element);
        addRow(child.shape, element, where, key, index);
      });
    }
  };

  for (const [name, documents] of Object.entries(collections)) {
    const shape = rootShape(shapes, name);
    if (!shape) throw new SchemaError(`No table holds the collection "${name}"`);
    if (!Array.isArray(documents)) throw new TypeError(`Collection "${name}" must be an array of documents`);

    let entries = documents.map((document: unknown, index) => {
      const location = `${name}[${index}]`;
      if (!isPlainObject(document)) throw mismatch(location, "an object", document);
      return { document, location };
    });

    if (mode === "upsert" && shape.key.kind === "field") {
      upserted.add(shape.table.name);
      // The same document twice in one load: the last one wins, as it would across two loads.
      const latest = new Map<unknown, number>();
      const unique: typeof entries = [];
      for (const entry of entries) {
        let key: unknown = entry.document;
        for (const part of shape.key.path ?? []) key = isPlainObject(key) ? own(key, part) : undefined;
        if (typeof key === "bigint") key = key.toString();
        const seen = latest.get(key);
        if (seen !== undefined && key !== undefined && key !== null) {
          unique[seen] = entry;
        } else {
          latest.set(key, unique.length);
          unique.push(entry);
        }
      }
      entries = unique;
    }
    for (const entry of entries) addRow(shape, entry.document, entry.location);
  }

  const statements: Statement[] = [];
  for (const table of schema.tables) {
    const shape = shapes.get(table.name) as TableShape;

    // A replaced document brings a complete set of nested rows; the previous ones go first.
    // Deeper levels follow through ON DELETE CASCADE.
    if (table.parent !== undefined && upserted.has(table.parent) && shape.parent) {
      const parent = shapes.get(table.parent) as TableShape;
      const keys = (rows.get(table.parent) ?? []).map((row) => ({ k: row[parent.key.name] }));
      const text = deleteText(shape, shape.parent);
      for (const batch of chunks(keys, batchSize)) statements.push({ text, values: [serialise(batch)] });
    }

    const tableRows = rows.get(table.name);
    if (!tableRows || tableRows.length === 0) continue;
    const text = insertText(shape, upserted.has(table.name));
    for (const batch of chunks(tableRows, batchSize)) statements.push({ text, values: [serialise(batch)] });
  }
  return statements;
}
