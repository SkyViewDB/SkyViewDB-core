/**
 * A tokenizer for PostgreSQL scripts.
 *
 * It follows the server's lexical rules for the constructs that can hide a semicolon or a quote: string
 * literals, escape strings (`E'..'`), quoted identifiers, dollar-quoted bodies, and line and block comments.
 */

/** Characters that continue an identifier. PostgreSQL treats every non-ASCII character as a letter. */
const IDENTIFIER_START = /[A-Za-z_\u0080-￿]/;
const IDENTIFIER_RUN = /[A-Za-z0-9_$\u0080-￿]*/y;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;
const WHITESPACE = /[ \t\n\r\f\v]/;

export interface ScanOptions {
  /**
   * Refuse a backslash directly before a quote in an ordinary string. Whether that backslash escapes the quote
   * depends on the server's `standard_conforming_strings` setting, so the statement boundary is ambiguous.
   */
  strictStrings?: boolean;
}

export class SqlSyntaxError extends Error {
  override name = "SqlSyntaxError";
}

function scan(script: string, options: ScanOptions): string[] {
  const statements: string[] = [];
  let start = 0;
  let hasContent = false;
  let i = 0;

  const push = (end: number) => {
    const text = script.slice(start, end).trim();
    if (text !== "" && hasContent) statements.push(text);
    hasContent = false;
  };

  /** Consumes a quoted token that starts at `from`. `escapes` enables backslash escapes (E'..'). */
  const quoted = (from: number, quote: string, escapes: boolean): number => {
    let j = from + 1;
    for (;;) {
      if (j >= script.length) {
        throw new SqlSyntaxError(quote === "'" ? "Unterminated string literal" : "Unterminated quoted identifier");
      }
      const char = script[j];
      if (escapes && char === "\\") {
        j += 2;
        continue;
      }
      if (char === quote) {
        if (script[j + 1] === quote) {
          j += 2;
          continue;
        }
        if (options.strictStrings && quote === "'" && !escapes) {
          let backslashes = 0;
          while (script[j - 1 - backslashes] === "\\") backslashes += 1;
          if (backslashes % 2 === 1) {
            throw new SqlSyntaxError("A backslash before a closing quote is ambiguous; use an E'..' string");
          }
        }
        return j + 1;
      }
      j += 1;
    }
  };

  while (i < script.length) {
    const char = script[i] as string;
    const next = script[i + 1];

    if (char === "-" && next === "-") {
      // A line comment ends at a line feed or a carriage return.
      while (i < script.length && script[i] !== "\n" && script[i] !== "\r") i += 1;
      continue;
    }

    if (char === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < script.length && depth > 0) {
        if (script[j] === "/" && script[j + 1] === "*") {
          depth += 1;
          j += 2;
        } else if (script[j] === "*" && script[j + 1] === "/") {
          depth -= 1;
          j += 2;
        } else {
          j += 1;
        }
      }
      if (depth > 0) throw new SqlSyntaxError("Unterminated block comment");
      i = j;
      continue;
    }

    if (char === "'" || char === '"') {
      i = quoted(i, char, false);
      hasContent = true;
      continue;
    }

    if (IDENTIFIER_START.test(char)) {
      // Take the whole word, so a "$" inside an identifier is never mistaken for a dollar quote.
      IDENTIFIER_RUN.lastIndex = i;
      IDENTIFIER_RUN.exec(script);
      const end = IDENTIFIER_RUN.lastIndex;
      const word = script.slice(i, end);
      hasContent = true;
      i = (word === "e" || word === "E") && script[end] === "'" ? quoted(end, "'", true) : end;
      continue;
    }

    if (char === "$") {
      DOLLAR_TAG.lastIndex = i;
      const tag = DOLLAR_TAG.exec(script)?.[0];
      if (tag) {
        const end = script.indexOf(tag, i + tag.length);
        if (end === -1) throw new SqlSyntaxError(`Unterminated dollar-quoted block ${tag}`);
        hasContent = true;
        i = end + tag.length;
        continue;
      }
    }

    if (char === ";") {
      push(i);
      i += 1;
      start = i;
      continue;
    }

    if (!WHITESPACE.test(char)) hasContent = true;
    i += 1;
  }

  push(script.length);
  return statements;
}

/**
 * Splits a SQL script into its statements.
 *
 * Useful wherever statements have to be sent one at a time: serverless HTTP drivers, the extended query
 * protocol, or a migration runner that records each step. Semicolons inside strings, quoted identifiers,
 * comments and dollar-quoted bodies (functions, `DO` blocks) are left alone.
 *
 * @throws {SqlSyntaxError} when a string, quoted identifier, comment or dollar-quoted block is never closed
 */
export function splitSqlStatements(script: string, options: ScanOptions = {}): string[] {
  return scan(script, options);
}
