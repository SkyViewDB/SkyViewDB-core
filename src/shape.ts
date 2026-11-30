/**
 * The document shape a table stores, rebuilt from a schema.
 *
 * Loading, querying and evolving all walk the same tree: keys of the source document map to a column,
 * to a nested object whose leaves are columns, or to a child table.
 */
import { SchemaError } from "./errors.js";
import { assertColumnType } from "./sqltypes.js";
import type { Column, Schema, Table } from "./types.js";

export type ShapeNode =
  | { kind: "column"; column: Column }
  | { kind: "object"; fields: Map<string, ShapeNode> }
  | { kind: "table"; shape: TableShape };

export interface TableShape {
  table: Table;
  key: Column;
  /** Present on nested tables. */
  parent?: Column;
  position?: Column;
  fields: Map<string, ShapeNode>;
}

function place(table: Table, fields: Map<string, ShapeNode>, path: readonly string[], node: ShapeNode): void {
  if (path.length === 0) throw new SchemaError(`Table "${table.name}" has a field with an empty path`);
  let level = fields;
  for (const key of path.slice(0, -1)) {
    let next = level.get(key);
    if (!next) {
      next = { kind: "object", fields: new Map() };
      level.set(key, next);
    }
    if (next.kind !== "object") {
      throw new SchemaError(`Table "${table.name}" stores "${path.join(".")}" both as a value and as an object`);
    }
    level = next.fields;
  }
  const leaf = path[path.length - 1] as string;
  if (level.has(leaf)) {
    throw new SchemaError(`Table "${table.name}" maps "${path.join(".")}" more than once`);
  }
  level.set(leaf, node);
}

/** Builds the shape of every table, keyed by table name. Throws {@link SchemaError} when the schema is inconsistent. */
export function buildShapes(schema: Schema): Map<string, TableShape> {
  const shapes = new Map<string, TableShape>();

  for (const table of schema.tables) {
    if (shapes.has(table.name)) throw new SchemaError(`Table "${table.name}" is defined more than once`);
    const names = new Set<string>();
    for (const column of table.columns) {
      if (names.has(column.name)) throw new SchemaError(`Table "${table.name}" has two columns named "${column.name}"`);
      names.add(column.name);
      assertColumnType(column.type);
    }
    const key = table.columns.find((column) => column.name === table.primaryKey);
    if (!key) throw new SchemaError(`Table "${table.name}" has no column for its primary key "${table.primaryKey}"`);

    const shape: TableShape = { table, key, fields: new Map() };
    for (const column of table.columns) {
      if (column.kind === "field") {
        if (!column.path) throw new SchemaError(`Column "${table.name}.${column.name}" has no path`);
        place(table, shape.fields, column.path, { kind: "column", column });
      } else if (column.kind === "parent") {
        shape.parent = column;
      } else if (column.kind === "position") {
        shape.position = column;
      }
    }
    if (table.parent !== undefined && (!shape.parent || !shape.position)) {
      throw new SchemaError(`Nested table "${table.name}" needs a parent column and a position column`);
    }
    shapes.set(table.name, shape);
  }

  for (const shape of shapes.values()) {
    const parentName = shape.table.parent;
    if (parentName === undefined) continue;
    const parent = shapes.get(parentName);
    if (!parent) throw new SchemaError(`Table "${shape.table.name}" is nested in unknown table "${parentName}"`);
    place(parent.table, parent.fields, shape.table.path, { kind: "table", shape });
  }
  return shapes;
}

/** The table that holds the documents of a collection. */
export function rootShape(shapes: Map<string, TableShape>, collection: string): TableShape | undefined {
  for (const shape of shapes.values()) {
    if (shape.table.parent === undefined && shape.table.collection === collection) return shape;
  }
  return undefined;
}

/** Every column stored under a node, however deeply its objects nest. Child tables are not entered. */
export function leafColumns(node: ShapeNode): Column[] {
  if (node.kind === "column") return [node.column];
  if (node.kind === "table") return [];
  return [...node.fields.values()].flatMap(leafColumns);
}

export function containsTable(node: ShapeNode): boolean {
  if (node.kind === "table") return true;
  if (node.kind === "column") return false;
  return [...node.fields.values()].some(containsTable);
}
