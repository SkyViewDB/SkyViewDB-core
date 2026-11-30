import type { ColumnType, ScalarType } from "./types.js";

export const INT4_MIN = -2147483648;
export const INT4_MAX = 2147483647;
export const INT8_MIN = -(2n ** 63n);
export const INT8_MAX = 2n ** 63n - 1n;

export function isArrayType(type: ColumnType): boolean {
  return type.endsWith("[]");
}

/** The element type of an array type, or the type itself. */
export function baseType(type: ColumnType): ScalarType {
  return (isArrayType(type) ? type.slice(0, -2) : type) as ScalarType;
}

export function arrayOf(type: ScalarType): ColumnType {
  return type === "jsonb" ? "jsonb" : (`${type}[]` as ColumnType);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

function isCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= (days[month - 1] ?? 0);
}

export type StringFormat = "uuid" | "date" | "timestamp" | "timestamptz" | "text";

/** Classifies a string by the strictest PostgreSQL type that can hold it without changing its meaning. */
export function stringFormat(value: string): StringFormat {
  if (value.length === 36 && UUID.test(value)) return "uuid";
  if (value.length === 10) {
    const date = DATE.exec(value);
    return date && isCalendarDate(Number(date[1]), Number(date[2]), Number(date[3])) ? "date" : "text";
  }
  if (value.length >= 16 && value.length <= 35) {
    const match = DATE_TIME.exec(value);
    if (!match || !isCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))) return "text";
    if (Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6] ?? 0) > 59) return "text";
    return match[7] ? "timestamptz" : "timestamp";
  }
  return "text";
}

const STRING_TYPES: ReadonlySet<ScalarType> = new Set(["text", "uuid", "date", "timestamp", "timestamptz"]);
const INTEGER_TYPES: ReadonlySet<ScalarType> = new Set(["integer", "bigint"]);
const NUMBER_TYPES: ReadonlySet<ScalarType> = new Set(["integer", "bigint", "numeric", "double precision"]);

export function isIntegerType(type: ScalarType): boolean {
  return INTEGER_TYPES.has(type);
}

export function isNumberType(type: ScalarType): boolean {
  return NUMBER_TYPES.has(type);
}

export function isStringType(type: ScalarType): boolean {
  return STRING_TYPES.has(type);
}

function widenScalar(a: ScalarType, b: ScalarType): ScalarType {
  if (a === b) return a;
  if (NUMBER_TYPES.has(a) && NUMBER_TYPES.has(b)) {
    if (INTEGER_TYPES.has(a) && INTEGER_TYPES.has(b)) return "bigint";
    // A double cannot represent every bigint, so that pair meets at numeric.
    const pair = new Set([a, b]);
    return pair.has("double precision") && pair.has("integer") ? "double precision" : "numeric";
  }
  if (STRING_TYPES.has(a) && STRING_TYPES.has(b)) return "text";
  return "jsonb";
}

/**
 * The narrowest type that can hold every value of both types without losing information.
 * Anything that has no common typed home meets at `jsonb`.
 */
export function widen(a: ColumnType, b: ColumnType): ColumnType {
  if (a === b) return a;
  if (isArrayType(a) !== isArrayType(b)) return "jsonb";
  const scalar = widenScalar(baseType(a), baseType(b));
  if (!isArrayType(a)) return scalar;
  // An array of timestamps cannot be rewritten as ISO text in place, so it moves to jsonb, which can.
  const timestamps = [a, b].some((type) => TIMESTAMP_TYPES.has(baseType(type)));
  return scalar === "text" && timestamps ? "jsonb" : arrayOf(scalar);
}

const TIMESTAMP_TYPES: ReadonlySet<ScalarType> = new Set(["timestamp", "timestamptz"]);

/**
 * The expression that converts the existing values of a column when its type is widened from `from` to `to`.
 * Values keep the form they have when read as JSON: a timestamp that becomes text stays ISO 8601.
 */
export function castExpression(column: string, from: ColumnType, to: ColumnType): string {
  if (to === "jsonb") return `to_jsonb(${column})`;
  if (to === "text" && TIMESTAMP_TYPES.has(baseType(from))) return `to_jsonb(${column}) #>> '{}'`;
  return `${column}::${to}`;
}

const SCALAR_TYPES: ReadonlySet<string> = new Set([
  "boolean",
  "integer",
  "bigint",
  "numeric",
  "double precision",
  "text",
  "uuid",
  "date",
  "timestamp",
  "timestamptz",
  "jsonb",
]);

/** Guards every place a type is written into SQL: a schema may have been edited by hand or loaded from a file. */
export function assertColumnType(type: string): asserts type is ColumnType {
  const scalar = type.endsWith("[]") ? type.slice(0, -2) : type;
  if (!SCALAR_TYPES.has(scalar) || type === "jsonb[]") {
    throw new TypeError(`Unsupported column type "${type}"`);
  }
}

/** Key columns can only be compared when they belong to the same family of types. */
export function keyFamily(type: ColumnType): "integer" | "text" | "uuid" | null {
  if (type === "integer" || type === "bigint") return "integer";
  if (type === "text") return "text";
  if (type === "uuid") return "uuid";
  return null;
}
