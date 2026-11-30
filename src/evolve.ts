import {
  buildChildren,
  buildTable,
  claimTableName,
  newBuilder,
  observeCollection,
  planField,
  reservedColumnNames,
  resolveOptions,
  scalarTypeOf,
  type FieldTarget,
  type ObjectStats,
  type ResolvedOptions,
  type ValueStats,
} from "./analyze.js";
import { createTableStatements, indexNames } from "./ddl.js";
import { fit, quoteIdentifier, toIdentifier } from "./identifiers.js";
import { buildShapes, leafColumns, rootShape, type ShapeNode, type TableShape } from "./shape.js";
import { arrayOf, baseType, castExpression, isArrayType, isNumberType, widen } from "./sqltypes.js";
import type { Collections, Column, ColumnType, InferOptions, Schema, Table } from "./types.js";

export interface Evolution {
  /** The schema after the migration. The schema passed in is left untouched. */
  schema: Schema;
  /** The migration: statements that take a database from the old schema to the new one. Empty when nothing changed. */
  statements: string[];
  /**
   * Differences that cannot be migrated without a decision, such as a field that held objects and now holds
   * numbers. Nothing is changed for these; documents that hit them will not load until the schema is adjusted.
   */
  conflicts: string[];
}

function seen(stats: ValueStats): string {
  const kinds: string[] = [];
  if (stats.booleans > 0) kinds.push("booleans");
  if (stats.integers + stats.bigints + stats.decimals > 0) kinds.push("numbers");
  if (stats.strings > 0) kinds.push("strings");
  if (stats.objects > 0) kinds.push("objects");
  if (stats.arrays > 0) {
    const elements = stats.elements;
    const objectsOnly = elements !== undefined && elements.present > 0 && elements.objects === elements.present;
    kinds.push(objectsOnly ? "arrays of objects" : "arrays");
  }
  if (stats.others > 0) kinds.push("other values");
  return kinds.join(" and ");
}

/** The type the new values of an existing column call for, or `null` when they say nothing about it. */
function observedType(
  column: Column,
  stats: ValueStats,
  route: readonly string[],
  options: ResolvedOptions,
): ColumnType | null {
  if (stats.present === 0) return null;
  if (options.json.has(route.join(".")) || stats.others > 0 || stats.objects > 0) return "jsonb";

  let observed: ColumnType;
  if (stats.arrays > 0) {
    if (stats.arrays < stats.present) return "jsonb";
    const elements = stats.elements;
    if (!elements || elements.present === 0) {
      // Empty arrays fit any array column and say nothing about its element type.
      return isArrayType(column.type) || column.type === "jsonb" ? null : "jsonb";
    }
    const element = scalarTypeOf(elements, options);
    observed = element ? arrayOf(element) : "jsonb";
  } else {
    observed = scalarTypeOf(stats, options) ?? "jsonb";
  }

  // A column that was created as double precision keeps holding every kind of number.
  if (
    baseType(column.type) === "double precision" &&
    observed !== "jsonb" &&
    isNumberType(baseType(observed)) &&
    isArrayType(observed) === isArrayType(column.type)
  ) {
    return column.type;
  }
  return observed;
}

/**
 * Works out how a schema has to change to hold new documents, and the migration that gets it there.
 *
 * Changes only ever widen: new fields become nullable columns, new arrays of objects become tables, a column
 * that meets a wider value takes a wider type (`integer` → `numeric`, anything → `jsonb`), and a required
 * column that goes missing drops its `NOT NULL`. Existing data is converted in place and never discarded.
 *
 * Pass the same options that were used to infer the schema.
 *
 * @example
 * const { schema: next, statements, conflicts } = evolveSchema(schema, { orders: newOrders });
 */
export function evolveSchema(schema: Schema, collections: Collections, options: InferOptions = {}): Evolution {
  const next = structuredClone(schema);
  const resolved = resolveOptions(options);
  const shapes = buildShapes(next);
  // New tables must not take the name of a table or of an index that already exists.
  const builder = newBuilder(resolved, [
    ...next.tables.flatMap((table) => [table.name, fit(`${table.name}_pkey`)]),
    ...indexNames(next).values(),
  ]);
  const statements: string[] = [];
  const conflicts: string[] = [];

  /** Adds tables the builder has created since `start` to the schema and to the migration. */
  const createTables = (start: number): void => {
    const created = builder.created.slice(start);
    next.tables.push(...created);
    const indexes = indexNames(next);
    for (const table of created) statements.push(...createTableStatements(table, indexes));
  };

  const alterType = (table: Table, column: Column, type: ColumnType): void => {
    const name = quoteIdentifier(column.name);
    const using = castExpression(name, column.type, type);
    statements.push(`ALTER TABLE ${quoteIdentifier(table.name)} ALTER COLUMN ${name} TYPE ${type} USING ${using}`);
    column.type = type;
  };

  const relax = (table: Table, column: Column, where: string): void => {
    if (column.nullable) return;
    if (column.name === table.primaryKey) {
      conflicts.push(`${where}: the key of "${table.name}" is missing or null in some new documents`);
      return;
    }
    column.nullable = true;
    statements.push(
      `ALTER TABLE ${quoteIdentifier(table.name)} ALTER COLUMN ${quoteIdentifier(column.name)} DROP NOT NULL`,
    );
  };

  const retype = (table: Table, column: Column, stats: ValueStats, route: string[]): void => {
    const observed = observedType(column, stats, route, resolved);
    if (!observed) return;
    const target = widen(column.type, observed);
    if (target === column.type) return;

    const isKey = column.name === table.primaryKey;
    if ((isKey || column.references) && target !== "bigint") {
      conflicts.push(
        `${route.join(".")}: "${table.name}.${column.name}" is a key of type ${column.type}, ` +
          `but new documents hold ${seen(stats)} that need ${target}`,
      );
      return;
    }
    alterType(table, column, target);
    if (!isKey) return;
    // Columns pointing at a key have to be able to hold every value the key can.
    for (const other of next.tables) {
      for (const referencing of other.columns) {
        const reference = referencing.references;
        if (reference?.table === table.name && reference.column === column.name && referencing.type !== target) {
          alterType(other, referencing, target);
        }
      }
    }
  };

  const reconcile = (
    owner: TableShape,
    fields: Map<string, ShapeNode>,
    path: string[],
    route: string[],
    object: ObjectStats,
  ): void => {
    for (const [key, node] of fields) {
      const stats = object.fields.get(key);
      const here = [...route, key];
      const where = here.join(".");
      const sometimesAbsent = !stats || stats.nulls > 0 || stats.present + stats.nulls < object.count;

      if (node.kind === "column") {
        if (sometimesAbsent) relax(owner.table, node.column, where);
        if (stats) retype(owner.table, node.column, stats, here);
        continue;
      }

      if (node.kind === "object") {
        if (stats && stats.present > stats.objects) {
          conflicts.push(`${where}: the schema stores an object here, but new documents hold ${seen(stats)}`);
          continue;
        }
        if (sometimesAbsent) for (const column of leafColumns(node)) relax(owner.table, column, where);
        if (stats?.object) reconcile(owner, node.fields, [...path, key], here, stats.object);
        continue;
      }

      if (!stats || stats.present === 0) continue;
      const elements = stats.elements;
      const fits =
        stats.arrays === stats.present &&
        (!elements || (elements.objects === elements.present && elements.nulls === 0 && elements.others === 0));
      if (!fits) {
        conflicts.push(`${where}: the schema stores an array of objects here, but new documents hold ${seen(stats)}`);
        continue;
      }
      if (elements?.object) reconcile(node.shape, node.shape.fields, [], here, elements.object);
    }

    // Fields the schema has not seen before. Existing rows have no value for them, so they are nullable.
    const target: FieldTarget = {
      columns: [],
      names: reservedColumnNames(owner.table.columns.map((column) => column.name)),
      children: [],
    };
    for (const [key, stats] of object.fields) {
      if (!fields.has(key)) planField(builder, target, [...path, key], [...route, key], stats, object.count, true);
    }
    for (const column of target.columns) {
      owner.table.columns.push(column);
      statements.push(
        `ALTER TABLE ${quoteIdentifier(owner.table.name)} ADD COLUMN ${quoteIdentifier(column.name)} ${column.type}`,
      );
    }
    if (target.children.length > 0) {
      const start = builder.created.length;
      buildChildren(builder, owner.table, target.children);
      createTables(start);
    }
  };

  for (const [name, documents] of Object.entries(collections)) {
    const stats = observeCollection(name, documents);
    const shape = rootShape(shapes, name);
    if (shape) {
      if (stats.count > 0) reconcile(shape, shape.fields, [], [name], stats);
      continue;
    }
    // A collection the schema has never held.
    const start = builder.created.length;
    buildTable(builder, {
      name: claimTableName(builder, toIdentifier(name, "collection")),
      collection: name,
      path: [],
      route: [name],
      object: stats,
    });
    createTables(start);
  }

  return { schema: next, statements, conflicts };
}
