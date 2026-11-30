/** A schema object is inconsistent: an unknown table, a missing key column, two columns for one path. */
export class SchemaError extends Error {
  override name = "SchemaError";
}

/**
 * A document does not fit the schema it is being loaded into.
 *
 * `location` points at the offending value, for example `orders[3].items[0].qty`.
 * Call `evolveSchema` with the new documents to get the migration that makes them fit.
 */
export class SchemaMismatchError extends Error {
  override name = "SchemaMismatchError";
  readonly location: string;

  constructor(location: string, problem: string) {
    super(`${location}: ${problem}`);
    this.location = location;
  }
}

/** SQL handed to `guardQuery` is not a single read-only query. */
export class QueryRejectedError extends Error {
  override name = "QueryRejectedError";
}
