import { SchemaError } from "./errors.js";
import { quoteIdentifier, quoteLiteral } from "./identifiers.js";
import { buildShapes, containsTable, leafColumns, rootShape, type ShapeNode, type TableShape } from "./shape.js";
import type { Schema } from "./types.js";

export interface JsonQueryOptions {
  /**
   * A filter on the documents, written against the alias `t`: `"t.total > $1"`.
   * It is inserted as written, so pass values as parameters rather than building them into the string.
   */
  where?: string;
  /** Return at most this many documents. */
  limit?: number;
}

/** PostgreSQL functions take at most 100 arguments, so objects are assembled 50 pairs at a time. */
const PAIRS_PER_CALL = 50;

/** `alias` names the row being read; `level` counts the nested tables above it; `depth` is only indentation. */
interface Scope {
  alias: string;
  level: number;
}

function objectExpression(owner: TableShape, fields: Map<string, ShapeNode>, scope: Scope, depth: number): string {
  const pad = "  ".repeat(depth);
  const pairs = [...fields].map(([key, node]) => `${quoteLiteral(key)}, ${valueExpression(owner, node, scope, depth)}`);
  if (pairs.length === 0) return "'{}'::jsonb";
  const calls: string[] = [];
  for (let start = 0; start < pairs.length; start += PAIRS_PER_CALL) {
    const lines = pairs.slice(start, start + PAIRS_PER_CALL).map((pair) => `${pad}  ${pair}`);
    calls.push(`jsonb_build_object(\n${lines.join(",\n")}\n${pad})`);
  }
  return calls.join(" || ");
}

function valueExpression(owner: TableShape, node: ShapeNode, scope: Scope, depth: number): string {
  const { alias } = scope;
  if (node.kind === "column") return `${alias}.${quoteIdentifier(node.column.name)}`;

  if (node.kind === "object") {
    const object = objectExpression(owner, node.fields, scope, depth + 1);
    const leaves = leafColumns(node);
    // An optional object that was absent left every one of its columns null; read it back as null.
    if (containsTable(node) || leaves.length === 0 || leaves.some((column) => !column.nullable)) return object;
    const absent = leaves.map((column) => `${alias}.${quoteIdentifier(column.name)} IS NULL`).join(" AND ");
    return `CASE WHEN ${absent} THEN NULL ELSE ${object} END`;
  }

  const child = node.shape;
  const parent = child.parent;
  const position = child.position;
  if (!parent || !position) throw new SchemaError(`Nested table "${child.table.name}" has no parent column`);
  const inner = `t${scope.level + 1}`;
  const pad = "  ".repeat(depth + 1);
  const key = parent.references?.column ?? owner.table.primaryKey;
  return (
    "COALESCE((\n" +
    `${pad}  SELECT jsonb_agg(${objectExpression(child, child.fields, { alias: inner, level: scope.level + 1 }, depth + 2)} ` +
    `ORDER BY ${inner}.${quoteIdentifier(position.name)})\n` +
    `${pad}  FROM ${quoteIdentifier(child.table.name)} AS ${inner}\n` +
    `${pad}  WHERE ${inner}.${quoteIdentifier(parent.name)} = ${alias}.${quoteIdentifier(key)}\n` +
    `${pad}), '[]'::jsonb)`
  );
}

/**
 * Builds the query that reads rows back as the documents they were loaded from.
 *
 * The result has one row per document and one column, `document`. Nested objects and arrays are reassembled
 * inside PostgreSQL in a single statement, with nested rows in their original order.
 *
 * @param collection the collection name passed to `inferSchema`, or the name of any table in the schema
 */
export function toJsonQuery(schema: Schema, collection: string, options: JsonQueryOptions = {}): string {
  const shapes = buildShapes(schema);
  const shape = rootShape(shapes, collection) ?? shapes.get(collection);
  if (!shape) throw new SchemaError(`No table holds the collection "${collection}"`);

  const order =
    shape.parent && shape.position
      ? `t.${quoteIdentifier(shape.parent.name)}, t.${quoteIdentifier(shape.position.name)}`
      : `t.${quoteIdentifier(shape.table.primaryKey)}`;

  let text =
    `SELECT ${objectExpression(shape, shape.fields, { alias: "t", level: 0 }, 0)} AS document\n` +
    `FROM ${quoteIdentifier(shape.table.name)} AS t`;
  if (options.where !== undefined && options.where.trim() !== "") text += `\nWHERE ${options.where}`;
  text += `\nORDER BY ${order}`;
  if (options.limit !== undefined) {
    if (!Number.isInteger(options.limit) || options.limit < 0) {
      throw new TypeError("limit must be a non-negative integer");
    }
    text += `\nLIMIT ${options.limit}`;
  }
  return text;
}
