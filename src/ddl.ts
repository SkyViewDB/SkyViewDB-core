import { SchemaError } from "./errors.js";
import { fit, quoteIdentifier, uniqueName } from "./identifiers.js";
import { assertColumnType } from "./sqltypes.js";
import type { Column, Schema, Table } from "./types.js";

function columnDefinition(table: Table, column: Column): string {
  assertColumnType(column.type);
  const parts = [quoteIdentifier(column.name), column.type];

  if (column.name === table.primaryKey) {
    parts.push("PRIMARY KEY");
    // Rows inserted outside this library still get a key.
    if (column.kind === "key") parts.push("DEFAULT gen_random_uuid()");
  } else if (!column.nullable) {
    parts.push("NOT NULL");
  }

  const reference = column.references;
  if (reference && !reference.deferred) {
    parts.push(`REFERENCES ${quoteIdentifier(reference.table)} (${quoteIdentifier(reference.column)})`);
    // Rows of a nested table are part of their parent document and go when it goes.
    if (column.kind === "parent") parts.push("ON DELETE CASCADE");
  }
  return parts.join(" ");
}

function isIndexed(table: Table, column: Column): boolean {
  return column.references !== undefined && column.name !== table.primaryKey;
}

/**
 * The name of the index on every reference column of a schema.
 *
 * Indexes share a namespace with tables, and two tables can arrive at the same `<table>_<column>_idx`, so names
 * are handed out across the whole schema. The assignment depends only on the order of tables and columns:
 * appending tables to a schema never renames an index that already exists.
 */
export function indexNames(schema: Schema): Map<Column, string> {
  const taken = new Set(schema.tables.map((table) => table.name));
  const names = new Map<Column, string>();
  for (const table of schema.tables) {
    for (const column of table.columns) {
      if (isIndexed(table, column)) names.set(column, uniqueName(fit(`${table.name}_${column.name}_idx`), taken));
    }
  }
  return names;
}

/** `CREATE TABLE` for one table, followed by the indexes on its reference columns. */
export function createTableStatements(table: Table, indexes: Map<Column, string>): string[] {
  if (!table.columns.some((column) => column.name === table.primaryKey)) {
    throw new SchemaError(`Table "${table.name}" has no column for its primary key "${table.primaryKey}"`);
  }
  const columns = table.columns.map((column) => `  ${columnDefinition(table, column)}`);
  const statements = [`CREATE TABLE ${quoteIdentifier(table.name)} (\n${columns.join(",\n")}\n)`];

  const position = table.columns.find((column) => column.kind === "position");
  for (const column of table.columns) {
    const name = indexes.get(column);
    if (name === undefined) continue;
    // Reading a document's nested rows in order is the common case: index parent and position together.
    const indexed = column.kind === "parent" && position ? [column.name, position.name] : [column.name];
    statements.push(
      `CREATE INDEX ${quoteIdentifier(name)} ON ${quoteIdentifier(table.name)} (${indexed.map(quoteIdentifier).join(", ")})`,
    );
  }
  return statements;
}

/** Constraints that can only be added once both tables exist. */
export function deferredConstraintStatements(table: Table): string[] {
  return table.columns.flatMap((column) => {
    const reference = column.references;
    if (!reference?.deferred) return [];
    return [
      `ALTER TABLE ${quoteIdentifier(table.name)} ADD FOREIGN KEY (${quoteIdentifier(column.name)}) ` +
        `REFERENCES ${quoteIdentifier(reference.table)} (${quoteIdentifier(reference.column)}) ` +
        "DEFERRABLE INITIALLY DEFERRED",
    ];
  });
}

/**
 * The statements that create a schema, in an order PostgreSQL accepts.
 * Run them in one transaction; join them with `";\n"` to write a migration file.
 */
export function toDDL(schema: Schema): string[] {
  const indexes = indexNames(schema);
  return [
    ...schema.tables.flatMap((table) => createTableStatements(table, indexes)),
    ...schema.tables.flatMap(deferredConstraintStatements),
  ];
}
