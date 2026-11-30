/**
 * The relational model SkyViewDB derives from JSON.
 *
 * A {@link Schema} is plain data: it can be stored as JSON next to your migrations, compared between
 * versions, edited by hand, and passed back to every function in this package.
 */

/** PostgreSQL types a column can take. */
export type ScalarType =
  | "boolean"
  | "integer"
  | "bigint"
  | "numeric"
  | "double precision"
  | "text"
  | "uuid"
  | "date"
  | "timestamp"
  | "timestamptz"
  | "jsonb";

/** A scalar type, or a one-dimensional array of one (`"text[]"`). */
export type ColumnType = ScalarType | `${Exclude<ScalarType, "jsonb">}[]`;

/**
 * What a column holds.
 *
 * - `field`: the value found at `path` in a source document.
 * - `key`: a generated row key, used when the documents carry no usable identifier.
 * - `parent`: the key of the row this one was nested in.
 * - `position`: the index this row had in its parent's array.
 */
export type ColumnKind = "field" | "key" | "parent" | "position";

export interface Reference {
  table: string;
  column: string;
  /**
   * The constraint is checked when the transaction commits rather than after each statement.
   * Set for references that form a cycle, so both sides can be loaded in one transaction.
   */
  deferred?: boolean;
}

export interface Column {
  name: string;
  type: ColumnType;
  nullable: boolean;
  kind: ColumnKind;
  /** Where the value lives inside a document of this table. Present when `kind` is `"field"`. */
  path?: string[];
  references?: Reference;
}

export interface Table {
  name: string;
  /** The collection whose documents this table, or one of its ancestors, holds. */
  collection: string;
  /** For a nested table: the table its rows belong to. */
  parent?: string;
  /** For a nested table: where the array lives inside a document of the parent table. Empty for a collection. */
  path: string[];
  /** Name of the primary key column. */
  primaryKey: string;
  columns: Column[];
}

export interface Schema {
  /** Tables in creation order: a table always comes after the tables it references. */
  tables: Table[];
}

/** Named collections of JSON documents, for example `{ orders: [...], customers: [...] }`. */
export type Collections = Readonly<Record<string, readonly unknown[]>>;

/** A parameterised SQL statement. Its shape is accepted as-is by node-postgres. */
export interface Statement {
  text: string;
  values: string[];
}

export interface InferOptions {
  /**
   * How many levels of nested objects become columns of their own (`address.city` → `address_city`).
   * Objects nested deeper are stored as `jsonb`. Default `2`.
   */
  flattenDepth?: number;
  /** Turn arrays of objects into child tables. When `false` they are stored as `jsonb`. Default `true`. */
  childTables?: boolean;
  /** Recognise dates, timestamps and UUIDs in strings. When `false` every string is `text`. Default `true`. */
  detectFormats?: boolean;
  /** Add foreign keys between collections when names and values line up. Default `true`. */
  detectReferences?: boolean;
  /** Column type for numbers with a fractional part. Default `"numeric"`. */
  decimalType?: "numeric" | "double precision";
  /**
   * Paths to store as `jsonb` without looking inside, written `collection.field.subfield`.
   * Use it for free-form payloads and for objects whose keys are data rather than field names.
   */
  json?: readonly string[];
}
