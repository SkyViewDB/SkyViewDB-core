import {
  buildTable,
  claimTableName,
  newBuilder,
  observeCollection,
  resolveOptions,
  type Builder,
} from "./analyze.js";
import { singular, toIdentifier } from "./identifiers.js";
import { keyFamily } from "./sqltypes.js";
import type { Collections, Column, InferOptions, Schema, Table } from "./types.js";

/** Names a reference column may be pointing at: `customer_id` and `customer.id` both suggest `customer`. */
function referenceTargets(column: Column): string[] {
  const path = column.path ?? [];
  const leaf = toIdentifier(path[path.length - 1] ?? "");
  const names: string[] = [];
  if (leaf.endsWith("_id") && leaf.length > 3) names.push(leaf.slice(0, -3));
  if (leaf === "id" && path.length > 1) names.push(toIdentifier(path[path.length - 2] ?? ""));
  if (column.name.endsWith("_id") && column.name.length > 3) names.push(column.name.slice(0, -3));
  return names;
}

function sameName(a: string, b: string): boolean {
  return a === b || singular(a) === b || a === singular(b) || singular(a) === singular(b);
}

/**
 * Adds a foreign key where a column is named after another collection, has a compatible type,
 * and every value it holds exists as a key of that collection.
 */
function detectReferences(builder: Builder): void {
  const targets = builder.created.filter((table) => {
    const key = table.columns.find((column) => column.name === table.primaryKey);
    return !table.parent && key?.kind === "field";
  });

  for (const table of builder.created) {
    for (const column of table.columns) {
      if (column.kind !== "field" || column.name === table.primaryKey) continue;
      const family = keyFamily(column.type);
      const values = builder.columnStats.get(column)?.distinct;
      if (!family || !values || values.size === 0) continue;

      const names = referenceTargets(column);
      const target = targets.find((candidate) => {
        if (!names.some((name) => sameName(candidate.name, name))) return false;
        const key = candidate.columns.find((other) => other.name === candidate.primaryKey);
        if (!key || keyFamily(key.type) !== family) return false;
        const keys = builder.columnStats.get(key)?.distinct;
        if (!keys) return false;
        for (const value of values) if (!keys.has(value)) return false;
        return true;
      });
      if (target) column.references = { table: target.name, column: target.primaryKey };
    }
  }
}

/**
 * Orders tables so each comes after the tables it references. A reference that closes a cycle cannot be
 * satisfied by ordering, so it is marked deferred and checked when the loading transaction commits.
 */
export function orderTables(tables: readonly Table[]): Table[] {
  const ordered: Table[] = [];
  const placed = new Set<string>();
  const remaining = [...tables];
  const known = new Set(tables.map((table) => table.name));

  const blockers = (table: Table) =>
    table.columns.filter((column) => {
      const reference = column.references;
      if (!reference || reference.deferred || !known.has(reference.table)) return false;
      return !placed.has(reference.table);
    });

  for (const table of tables) {
    for (const column of table.columns) {
      if (column.references?.table === table.name && column.kind === "field") column.references.deferred = true;
    }
  }

  while (remaining.length > 0) {
    let index = remaining.findIndex((table) => blockers(table).length === 0);
    if (index === -1) {
      index = 0;
      for (const column of blockers(remaining[0] as Table)) {
        if (column.references) column.references.deferred = true;
      }
    }
    const [table] = remaining.splice(index, 1) as [Table];
    ordered.push(table);
    placed.add(table.name);
  }
  return ordered;
}

/**
 * Derives a relational schema from JSON documents.
 *
 * Every collection becomes a table. Scalars become typed columns, nested objects are flattened into columns,
 * arrays of scalars become array columns, and arrays of objects become child tables that point back at their
 * parent. Anything without a stable shape is kept as `jsonb`, so no value is ever dropped.
 *
 * @example
 * const schema = inferSchema({ orders: [{ id: 1, total: 12.5, items: [{ sku: "A", qty: 2 }] }] });
 */
export function inferSchema(collections: Collections, options: InferOptions = {}): Schema {
  const builder = newBuilder(resolveOptions(options));

  for (const [name, documents] of Object.entries(collections)) {
    buildTable(builder, {
      name: claimTableName(builder, toIdentifier(name, "collection")),
      collection: name,
      path: [],
      route: [name],
      object: observeCollection(name, documents),
    });
  }

  if (builder.options.detectReferences) detectReferences(builder);
  return { tables: orderTables(builder.created) };
}
