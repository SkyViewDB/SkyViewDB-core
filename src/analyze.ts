/**
 * Observation and planning, shared by `inferSchema` and `evolveSchema`.
 *
 * Documents are read once into {@link ValueStats}: counts of what was seen at each key. A plan is then derived
 * from the counts alone, so the result does not depend on document order and memory stays proportional to the
 * shape of the data rather than its size.
 */
import { fit, singular, toIdentifier, uniqueName } from "./identifiers.js";
import {
  arrayOf,
  INT4_MAX,
  INT4_MIN,
  INT8_MAX,
  INT8_MIN,
  keyFamily,
  stringFormat,
  type StringFormat,
} from "./sqltypes.js";
import type { Column, ColumnType, InferOptions, ScalarType, Table } from "./types.js";

/** A nested object with more distinct keys than this is treated as a map of data, and stored as jsonb. */
const MAX_FLATTENED_KEYS = 24;

/** Names PostgreSQL gives to hidden columns of every table. A user column cannot take one, even quoted. */
const SYSTEM_COLUMNS = ["tableoid", "xmin", "cmin", "xmax", "cmax", "ctid"] as const;

/** The column names already spoken for in a table, before any of its own columns are named. */
export function reservedColumnNames(existing: Iterable<string> = []): Set<string> {
  return new Set<string>([...SYSTEM_COLUMNS, ...existing]);
}

export interface ResolvedOptions {
  flattenDepth: number;
  childTables: boolean;
  detectFormats: boolean;
  detectReferences: boolean;
  decimalType: "numeric" | "double precision";
  json: ReadonlySet<string>;
}

export function resolveOptions(options: InferOptions = {}): ResolvedOptions {
  const flattenDepth = options.flattenDepth ?? 2;
  if (!Number.isInteger(flattenDepth) || flattenDepth < 0) {
    throw new TypeError("flattenDepth must be a non-negative integer");
  }
  return {
    flattenDepth,
    childTables: options.childTables ?? true,
    detectFormats: options.detectFormats ?? true,
    detectReferences: options.detectReferences ?? true,
    decimalType: options.decimalType ?? "numeric",
    json: new Set(options.json ?? []),
  };
}

export interface ValueStats {
  /** Times a non-null value was seen. */
  present: number;
  /** Times an explicit null was seen. Absent keys are derived from the owner's count. */
  nulls: number;
  booleans: number;
  /** Whole numbers that fit a 32-bit integer. */
  integers: number;
  /** Whole numbers that need 64 bits. */
  bigints: number;
  /** Every other finite number. */
  decimals: number;
  strings: number;
  formats: Record<StringFormat, number>;
  objects: number;
  arrays: number;
  /** Values JSON has no type for, such as class instances. */
  others: number;
  object?: ObjectStats;
  elements?: ValueStats;
  /** Distinct scalar values, recorded only for keys that look like identifiers. */
  distinct?: Set<string | number>;
  duplicates: boolean;
}

export interface ObjectStats {
  count: number;
  fields: Map<string, ValueStats>;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isKeyLike(key: string): boolean {
  const name = toIdentifier(key);
  return name === "id" || name === "_id" || name === "uuid" || name === "guid" || name.endsWith("_id");
}

function newValueStats(track: boolean): ValueStats {
  return {
    present: 0,
    nulls: 0,
    booleans: 0,
    integers: 0,
    bigints: 0,
    decimals: 0,
    strings: 0,
    formats: { uuid: 0, date: 0, timestamp: 0, timestamptz: 0, text: 0 },
    objects: 0,
    arrays: 0,
    others: 0,
    duplicates: false,
    ...(track ? { distinct: new Set<string | number>() } : {}),
  };
}

export function newObjectStats(): ObjectStats {
  return { count: 0, fields: new Map() };
}

function remember(stats: ValueStats, value: string | number): void {
  if (!stats.distinct) return;
  if (stats.distinct.has(value)) stats.duplicates = true;
  else stats.distinct.add(value);
}

function observeValue(stats: ValueStats, value: unknown): void {
  if (value === null || value === undefined) {
    stats.nulls += 1;
    return;
  }
  switch (typeof value) {
    case "boolean":
      stats.present += 1;
      stats.booleans += 1;
      return;
    case "number":
      // JSON has no NaN or Infinity; like JSON.stringify, read them as null.
      if (!Number.isFinite(value)) {
        stats.nulls += 1;
        return;
      }
      stats.present += 1;
      if (!Number.isInteger(value)) stats.decimals += 1;
      else if (value >= INT4_MIN && value <= INT4_MAX) stats.integers += 1;
      else if (Number.isSafeInteger(value)) stats.bigints += 1;
      else stats.decimals += 1;
      remember(stats, value);
      return;
    case "bigint":
      stats.present += 1;
      if (value >= BigInt(INT4_MIN) && value <= BigInt(INT4_MAX)) stats.integers += 1;
      else if (value >= INT8_MIN && value <= INT8_MAX) stats.bigints += 1;
      else stats.decimals += 1;
      remember(stats, Number.isSafeInteger(Number(value)) ? Number(value) : value.toString());
      return;
    case "string":
      stats.present += 1;
      stats.strings += 1;
      stats.formats[stringFormat(value)] += 1;
      remember(stats, value);
      return;
    case "object":
      if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) {
          stats.nulls += 1;
          return;
        }
        stats.present += 1;
        stats.strings += 1;
        stats.formats.timestamptz += 1;
        return;
      }
      if (Array.isArray(value)) {
        stats.present += 1;
        stats.arrays += 1;
        stats.elements ??= newValueStats(false);
        for (const element of value) observeValue(stats.elements, element);
        return;
      }
      if (isPlainObject(value)) {
        stats.present += 1;
        stats.objects += 1;
        stats.object ??= newObjectStats();
        observeObject(stats.object, value);
        return;
      }
      stats.present += 1;
      stats.others += 1;
      return;
    default:
      // Functions and symbols do not exist in JSON.
      stats.nulls += 1;
  }
}

export function observeObject(stats: ObjectStats, object: Record<string, unknown>): void {
  stats.count += 1;
  for (const key of Object.keys(object)) {
    const value = object[key];
    if (value === undefined) continue;
    let field = stats.fields.get(key);
    if (!field) {
      field = newValueStats(isKeyLike(key));
      stats.fields.set(key, field);
    }
    observeValue(field, value);
  }
}

/** Reads every document of a collection. Throws when an entry is not an object. */
export function observeCollection(name: string, documents: readonly unknown[]): ObjectStats {
  if (!Array.isArray(documents)) {
    throw new TypeError(`Collection "${name}" must be an array of documents`);
  }
  const stats = newObjectStats();
  documents.forEach((document, index) => {
    if (!isPlainObject(document)) {
      throw new TypeError(`${name}[${index}] must be an object, got ${describeValue(document)}`);
    }
    observeObject(stats, document);
  });
  return stats;
}

export function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (value instanceof Date) return "a date";
  if (typeof value === "object") return "an object";
  if (typeof value === "string") return "a string";
  return `a ${typeof value}`;
}

/** The scalar type that holds every non-null value seen, or `null` when the values are not all one kind of scalar. */
export function scalarTypeOf(stats: ValueStats, options: ResolvedOptions): ScalarType | null {
  if (stats.objects > 0 || stats.arrays > 0 || stats.others > 0) return null;
  const numbers = stats.integers + stats.bigints + stats.decimals;
  const kinds = Number(stats.booleans > 0) + Number(numbers > 0) + Number(stats.strings > 0);
  if (kinds !== 1) return null;
  if (stats.booleans > 0) return "boolean";
  if (numbers > 0) {
    if (stats.decimals > 0) return options.decimalType;
    return stats.bigints > 0 ? "bigint" : "integer";
  }
  if (!options.detectFormats) return "text";
  for (const format of ["uuid", "date", "timestamptz", "timestamp"] as const) {
    if (stats.formats[format] === stats.strings) return format;
  }
  return "text";
}

export type Plan =
  /** Nothing to go on: only nulls, or only empty arrays. */
  | { kind: "unknown"; emptyArrays: boolean }
  | { kind: "column"; type: ColumnType }
  /** A nested object whose fields become columns of the owning table. */
  | { kind: "object"; object: ObjectStats }
  /** An array of objects that becomes a table of its own. */
  | { kind: "table"; object: ObjectStats };

/**
 * Decides how the values seen at one key are stored.
 *
 * @param route collection name followed by every key down to this value
 * @param depth number of objects this value is nested in, within its table
 */
export function planValue(stats: ValueStats, route: readonly string[], depth: number, options: ResolvedOptions): Plan {
  if (options.json.has(route.join("."))) return { kind: "column", type: "jsonb" };
  if (stats.present === 0) return { kind: "unknown", emptyArrays: false };
  if (stats.others > 0) return { kind: "column", type: "jsonb" };

  const scalars = stats.booleans + stats.integers + stats.bigints + stats.decimals + stats.strings;
  const kinds = Number(scalars > 0) + Number(stats.objects > 0) + Number(stats.arrays > 0);
  if (kinds > 1) return { kind: "column", type: "jsonb" };

  if (stats.object && stats.objects > 0) {
    const keys = stats.object.fields.size;
    const flatten = depth < options.flattenDepth && keys > 0 && keys <= MAX_FLATTENED_KEYS;
    return flatten ? { kind: "object", object: stats.object } : { kind: "column", type: "jsonb" };
  }

  if (stats.elements && stats.arrays > 0) {
    const elements = stats.elements;
    if (elements.present === 0) {
      return elements.nulls > 0 ? { kind: "column", type: "jsonb" } : { kind: "unknown", emptyArrays: true };
    }
    if (elements.object && elements.objects === elements.present && elements.nulls === 0) {
      return options.childTables ? { kind: "table", object: elements.object } : { kind: "column", type: "jsonb" };
    }
    const element = scalarTypeOf(elements, options);
    return { kind: "column", type: element ? arrayOf(element) : "jsonb" };
  }

  return { kind: "column", type: scalarTypeOf(stats, options) ?? "jsonb" };
}

export interface PendingChild {
  /** Where the array lives inside a document of the owning table. */
  path: string[];
  route: string[];
  object: ObjectStats;
}

export interface FieldTarget {
  columns: Column[];
  names: Set<string>;
  children: PendingChild[];
}

export interface Builder {
  options: ResolvedOptions;
  /** Every relation name in use: tables, and the indexes created with them. */
  tableNames: Set<string>;
  /** Tables created through this builder, parents before children. */
  created: Table[];
  /** The observations behind each field column, for key and reference detection. */
  columnStats: Map<Column, ValueStats>;
}

export function newBuilder(options: ResolvedOptions, relationNames: Iterable<string> = []): Builder {
  return { options, tableNames: new Set(relationNames), created: [], columnStats: new Map() };
}

/**
 * Picks the name for a new table: unique among the relations of the schema, and never one that an unqualified
 * reference would resolve to a system catalog instead.
 */
export function claimTableName(builder: Builder, base: string): string {
  const name = uniqueName(base.startsWith("pg_") ? `_${base}` : base, builder.tableNames);
  // PostgreSQL names the index behind a primary key after its table.
  builder.tableNames.add(fit(`${name}_pkey`));
  return name;
}

/**
 * Adds the columns that store one field. A nested object contributes one column per leaf;
 * an array of objects is queued in `target.children` to become a table.
 */
export function planField(
  builder: Builder,
  target: FieldTarget,
  path: string[],
  route: string[],
  stats: ValueStats,
  ownerCount: number,
  forceNullable: boolean,
): void {
  const nullable = forceNullable || stats.nulls > 0 || stats.present + stats.nulls < ownerCount;
  const plan = planValue(stats, route, path.length - 1, builder.options);

  if (plan.kind === "object") {
    for (const [key, field] of plan.object.fields) {
      planField(builder, target, [...path, key], [...route, key], field, plan.object.count, nullable);
    }
    return;
  }
  if (plan.kind === "table") {
    target.children.push({ path, route, object: plan.object });
    return;
  }

  const column: Column = {
    name: uniqueName(toIdentifier(path.join("_")), target.names),
    type: plan.kind === "column" ? plan.type : "jsonb",
    nullable,
    kind: "field",
    path,
  };
  target.columns.push(column);
  builder.columnStats.set(column, stats);
}

function findNaturalKey(builder: Builder, fields: Column[], count: number, source: string): Column | undefined {
  if (count === 0) return undefined;
  const preferred = ["id", "_id", "uuid", "guid", `${singular(source)}_id`, `${source}_id`];
  const candidates = fields.filter((column) => {
    const stats = builder.columnStats.get(column);
    return (
      column.path?.length === 1 &&
      !column.nullable &&
      keyFamily(column.type) !== null &&
      stats?.distinct !== undefined &&
      !stats.duplicates &&
      stats.distinct.size === count
    );
  });
  for (const name of preferred) {
    const match = candidates.find((column) => column.name === name);
    if (match) return match;
  }
  return undefined;
}

export interface TableSpec {
  name: string;
  collection: string;
  parent?: Table;
  path: string[];
  route: string[];
  object: ObjectStats;
}

/** Builds a table and, recursively, the tables for its nested arrays. Returns the table; all are in `builder.created`. */
export function buildTable(builder: Builder, spec: TableSpec): Table {
  const target: FieldTarget = { columns: [], names: reservedColumnNames(), children: [] };
  for (const [key, field] of spec.object.fields) {
    planField(builder, target, [key], [...spec.route, key], field, spec.object.count, false);
  }

  const source = toIdentifier(spec.route[spec.route.length - 1] ?? spec.name);
  const naturalKey = findNaturalKey(builder, target.columns, spec.object.count, source);
  const leading: Column[] = [];
  let primaryKey: string;
  if (naturalKey) {
    primaryKey = naturalKey.name;
    leading.push(naturalKey);
  } else {
    primaryKey = uniqueName("row_id", target.names);
    leading.push({ name: primaryKey, type: "uuid", nullable: false, kind: "key" });
  }

  if (spec.parent) {
    const parent = spec.parent;
    const parentKey = parent.columns.find((column) => column.name === parent.primaryKey);
    if (!parentKey) throw new Error(`Table "${parent.name}" has no primary key column`);
    leading.push({
      name: uniqueName(`${parent.name}_${parent.primaryKey}`, target.names),
      type: parentKey.type,
      nullable: false,
      kind: "parent",
      references: { table: parent.name, column: parent.primaryKey },
    });
    leading.push({ name: uniqueName("position", target.names), type: "integer", nullable: false, kind: "position" });
  }

  const table: Table = {
    name: spec.name,
    collection: spec.collection,
    ...(spec.parent ? { parent: spec.parent.name } : {}),
    path: spec.path,
    primaryKey,
    columns: [...leading, ...target.columns.filter((column) => column !== naturalKey)],
  };
  builder.created.push(table);
  buildChildren(builder, table, target.children);
  return table;
}

/** Builds the tables for arrays of objects found under `parent`. */
export function buildChildren(builder: Builder, parent: Table, children: readonly PendingChild[]): void {
  for (const child of children) {
    buildTable(builder, {
      name: claimTableName(builder, `${parent.name}_${toIdentifier(child.path.join("_"))}`),
      collection: parent.collection,
      parent,
      path: child.path,
      route: child.route,
      object: child.object,
    });
  }
}
