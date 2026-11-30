/**
 * SkyViewDB core: JSON in, relational PostgreSQL out, and JSON back again.
 *
 * - {@link inferSchema} derives tables, types, keys and relationships from documents.
 * - {@link toDDL} writes the schema as `CREATE TABLE` statements.
 * - {@link toInserts} turns documents into parameterised statements that load them.
 * - {@link toJsonQuery} reads rows back as the original documents.
 * - {@link evolveSchema} produces the migration for documents the schema has not seen yet.
 * - {@link describeSchema} and {@link guardQuery} connect a language model to the result.
 */
export { inferSchema } from "./infer.js";
export { toDDL } from "./ddl.js";
export { toInserts, type LoadOptions } from "./load.js";
export { toJsonQuery, type JsonQueryOptions } from "./query.js";
export { evolveSchema, type Evolution } from "./evolve.js";
export { describeSchema } from "./describe.js";
export { guardQuery, type GuardOptions } from "./guard.js";
export { splitSqlStatements, SqlSyntaxError, type ScanOptions } from "./split.js";
export { quoteIdentifier, quoteLiteral, toIdentifier } from "./identifiers.js";
export { uuidv7 } from "./uuid.js";
export { QueryRejectedError, SchemaError, SchemaMismatchError } from "./errors.js";
export type {
  Collections,
  Column,
  ColumnKind,
  ColumnType,
  InferOptions,
  Reference,
  ScalarType,
  Schema,
  Statement,
  Table,
} from "./types.js";
