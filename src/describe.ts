import { buildShapes } from "./shape.js";
import type { Column, Schema, Table } from "./types.js";

function describeColumn(table: Table, column: Column): string {
  const notes: string[] = [];
  if (column.name === table.primaryKey) notes.push(column.kind === "key" ? "primary key, generated" : "primary key");
  if (column.references) notes.push(`references ${column.references.table}.${column.references.column}`);
  if (column.kind === "position") notes.push("index in the parent array, from 0");
  if (column.nullable) notes.push("nullable");

  const path = column.path ?? [];
  const source = path.join(".");
  if (column.kind === "field" && source !== column.name) notes.push(`JSON ${JSON.stringify(source)}`);

  return `  ${column.name} ${column.type}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`;
}

/**
 * Describes a schema in a few plain lines per table: columns, types, keys, relationships, and the JSON field
 * each column came from.
 *
 * The text is meant to be read by a language model. Put it in a prompt so the model can write SQL against
 * the real tables and join them correctly; it is shorter than the DDL and carries the same facts.
 */
export function describeSchema(schema: Schema): string {
  buildShapes(schema);
  return schema.tables
    .map((table) => {
      const origin =
        table.parent === undefined
          ? `one row per document in ${JSON.stringify(table.collection)}`
          : `one row per element of ${JSON.stringify(table.path.join("."))} in ${table.parent}`;
      return [`${table.name}: ${origin}`, ...table.columns.map((column) => describeColumn(table, column))].join("\n");
    })
    .join("\n\n");
}
