/** PostgreSQL truncates identifiers beyond this many bytes, which would let two long names collide. */
const MAX_IDENTIFIER_LENGTH = 63;

/**
 * Keywords PostgreSQL does not accept as a bare table or column name
 * (categories "reserved" and "reserved, can be function or type" of `pg_get_keywords()`).
 */
const RESERVED_WORDS = new Set(
  (
    "all analyse analyze and any array as asc asymmetric authorization binary both case cast check collate " +
    "collation column concurrently constraint create cross current_catalog current_date current_role " +
    "current_schema current_time current_timestamp current_user default deferrable desc distinct do else end " +
    "except false fetch for foreign freeze from full grant group having ilike in initially inner intersect into " +
    "is isnull join lateral leading left like limit localtime localtimestamp natural not notnull null offset on " +
    "only or order outer overlaps placing primary references returning right select session_user similar some " +
    "symmetric system_user table tablesample then to trailing true union unique user using variadic verbose " +
    "when where window with"
  ).split(" "),
);

/** Short, stable hash used to keep truncated identifiers distinct. */
function hash(text: string): string {
  let value = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    value ^= text.charCodeAt(i);
    value = Math.imul(value, 0x01000193);
  }
  return (value >>> 0).toString(16).padStart(8, "0");
}

/** Shortens a name to PostgreSQL's identifier limit, keeping it distinct from other long names. */
export function fit(name: string): string {
  if (name.length <= MAX_IDENTIFIER_LENGTH) return name;
  return `${name.slice(0, MAX_IDENTIFIER_LENGTH - 9)}_${hash(name)}`;
}

/**
 * Turns any JSON key into a lowercase snake_case SQL identifier.
 *
 * `unitPrice` → `unit_price`, `HTTPStatus` → `http_status`, `Délai (jours)` → `delai_jours`, `2nd` → `_2nd`.
 */
export function toIdentifier(input: string, fallback = "field"): string {
  const words = input
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z]{2,})/g, "$1_$2")
    .toLowerCase();

  let name = words
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_{2,}/g, "_")
    .replace(/_+$/, "");
  if (!input.startsWith("_")) name = name.replace(/^_+/, "");
  if (name === "" || name === "_") name = fallback;
  if (/^[0-9]/.test(name)) name = `_${name}`;
  return fit(name);
}

/** Returns `base`, or `base_2`, `base_3`… when the name is taken, and records the result in `taken`. */
export function uniqueName(base: string, taken: Set<string>): string {
  let name = fit(base);
  for (let n = 2; taken.has(name); n += 1) {
    const suffix = `_${n}`;
    name = `${fit(base).slice(0, MAX_IDENTIFIER_LENGTH - suffix.length)}${suffix}`;
  }
  taken.add(name);
  return name;
}

/** Quotes an identifier only when PostgreSQL requires it. Safe for any input. */
export function quoteIdentifier(name: string): string {
  if (/^[a-z_][a-z0-9_]*$/.test(name) && name.length <= MAX_IDENTIFIER_LENGTH && !RESERVED_WORDS.has(name)) {
    return name;
  }
  if (name.includes("\u0000")) throw new Error("An identifier cannot contain a NUL character");
  return `"${name.replace(/"/g, '""')}"`;
}

/** Quotes a string literal. Uses the escape form when a backslash is present so the result is setting-independent. */
export function quoteLiteral(value: string): string {
  if (value.includes("\u0000")) throw new Error("A string literal cannot contain a NUL character");
  const escaped = value.replace(/'/g, "''");
  return value.includes("\\") ? `E'${escaped.replace(/\\/g, "\\\\")}'` : `'${escaped}'`;
}

/** Best-effort singular form. Only ever used to compare names, never to create one. */
export function singular(name: string): string {
  if (name.endsWith("ies") && name.length > 3) return `${name.slice(0, -3)}y`;
  if (/(?:ses|xes|zes|ches|shes)$/.test(name)) return name.slice(0, -2);
  if (name.endsWith("s") && !name.endsWith("ss") && name.length > 1) return name.slice(0, -1);
  return name;
}
