import { QueryRejectedError } from "./errors.js";
import { splitSqlStatements, SqlSyntaxError } from "./split.js";

export interface GuardOptions {
  /** Upper bound on the rows returned, whatever the query asks for. Default `1000`. */
  maxRows?: number;
}

const READ_KEYWORDS = new Set(["select", "with", "values", "table"]);

/** The first word of a statement, past any comments and opening parentheses. */
function firstKeyword(statement: string): string {
  let i = 0;
  while (i < statement.length) {
    const char = statement[i] as string;
    if (/\s/.test(char) || char === "(") {
      i += 1;
    } else if (char === "-" && statement[i + 1] === "-") {
      while (i < statement.length && statement[i] !== "\n" && statement[i] !== "\r") i += 1;
    } else if (char === "/" && statement[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < statement.length && depth > 0) {
        if (statement[i] === "/" && statement[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (statement[i] === "*" && statement[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
    } else {
      break;
    }
  }
  return /^[A-Za-z_]+/.exec(statement.slice(i))?.[0].toLowerCase() ?? "";
}

/**
 * Prepares SQL written by a language model, or by anyone you do not fully trust, for execution.
 *
 * The text must be exactly one `SELECT` (or `WITH … SELECT`, `VALUES`, `TABLE`). It is returned wrapped as a
 * subquery with a row limit, a position where PostgreSQL itself refuses anything that is not a plain query:
 * statements that write, `SELECT … INTO`, and data-modifying CTEs are all syntax errors there.
 *
 * This is a first line of defence, not a sandbox. Always combine it with the two guarantees only the
 * database can give:
 *
 * 1. run the result inside `BEGIN TRANSACTION READ ONLY`, with a `statement_timeout`;
 * 2. connect as a role that has `SELECT` on the tables it may read and nothing else.
 *
 * @throws {QueryRejectedError} when the text is empty, holds several statements, or is not a query
 */
export function guardQuery(sql: string, options: GuardOptions = {}): string {
  const maxRows = options.maxRows ?? 1000;
  if (!Number.isInteger(maxRows) || maxRows < 1) throw new TypeError("maxRows must be a positive integer");

  let statements: string[];
  try {
    statements = splitSqlStatements(sql, { strictStrings: true });
  } catch (error) {
    if (error instanceof SqlSyntaxError) throw new QueryRejectedError(error.message);
    throw error;
  }
  if (statements.length === 0) throw new QueryRejectedError("The query is empty");
  if (statements.length > 1) throw new QueryRejectedError("Only a single statement is allowed");

  const statement = statements[0] as string;
  const keyword = firstKeyword(statement);
  if (!READ_KEYWORDS.has(keyword)) {
    throw new QueryRejectedError(
      keyword ? `Only read queries are allowed, got ${keyword.toUpperCase()}` : "Only read queries are allowed",
    );
  }
  // The line break keeps a trailing "--" comment from swallowing the closing parenthesis.
  return `SELECT * FROM (\n${statement}\n) AS result LIMIT ${maxRows}`;
}
