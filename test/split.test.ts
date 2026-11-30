import { describe, expect, it } from "vitest";
import { guardQuery, QueryRejectedError, splitSqlStatements, SqlSyntaxError } from "../src/index.js";

describe("splitSqlStatements", () => {
  it("splits on semicolons and drops empty statements", () => {
    expect(splitSqlStatements("SELECT 1; SELECT 2;;\n ; SELECT 3")).toEqual(["SELECT 1", "SELECT 2", "SELECT 3"]);
    expect(splitSqlStatements("")).toEqual([]);
    expect(splitSqlStatements(" ;\n-- only a comment\n; /* and another */ ")).toEqual([]);
  });

  it("leaves semicolons inside strings, identifiers and comments alone", () => {
    expect(splitSqlStatements(`SELECT 'a;b', "c;d", 'it''s; fine' -- trailing; comment\n; SELECT /* x; y */ 2`)).toEqual([
      `SELECT 'a;b', "c;d", 'it''s; fine' -- trailing; comment`,
      "SELECT /* x; y */ 2",
    ]);
  });

  it("handles nested block comments", () => {
    expect(splitSqlStatements("SELECT 1 /* a /* b; */ c; */; SELECT 2")).toEqual([
      "SELECT 1 /* a /* b; */ c; */",
      "SELECT 2",
    ]);
  });

  it("keeps dollar-quoted bodies whole", () => {
    const fn = "CREATE FUNCTION f() RETURNS int AS $body$ BEGIN RETURN 1; END; $body$ LANGUAGE plpgsql";
    expect(splitSqlStatements(`${fn}; DO $$ BEGIN PERFORM 1; END $$; SELECT $été$ ; ' $été$`)).toEqual([
      fn,
      "DO $$ BEGIN PERFORM 1; END $$",
      "SELECT $été$ ; ' $été$",
    ]);
  });

  it("does not mistake a dollar sign inside an identifier, or a parameter, for a dollar quote", () => {
    expect(splitSqlStatements("SELECT 1 AS a$x$; SELECT 2 AS b$x$")).toEqual(["SELECT 1 AS a$x$", "SELECT 2 AS b$x$"]);
    expect(splitSqlStatements("SELECT $1; SELECT $2")).toEqual(["SELECT $1", "SELECT $2"]);
  });

  it("follows backslash escapes in E'' strings only", () => {
    expect(splitSqlStatements(String.raw`SELECT E'a\'; still a string'; SELECT 2`)).toEqual([
      String.raw`SELECT E'a\'; still a string'`,
      "SELECT 2",
    ]);
    expect(splitSqlStatements(String.raw`SELECT 'a\'; SELECT 2`)).toEqual([String.raw`SELECT 'a\'`, "SELECT 2"]);
    // "nameE" is an identifier followed by an ordinary string, not an escape string.
    expect(splitSqlStatements(String.raw`SELECT nameE'a\'; SELECT 2`)).toEqual([
      String.raw`SELECT nameE'a\'`,
      "SELECT 2",
    ]);
  });

  it("ends a line comment at a carriage return as well as a line feed", () => {
    expect(splitSqlStatements("SELECT 1 -- note\r; SELECT 2")).toEqual(["SELECT 1 -- note", "SELECT 2"]);
  });

  it("reports what was left open", () => {
    expect(() => splitSqlStatements("SELECT 'open")).toThrow(SqlSyntaxError);
    expect(() => splitSqlStatements('SELECT "open')).toThrow(/quoted identifier/);
    expect(() => splitSqlStatements("SELECT /* open")).toThrow(/block comment/);
    expect(() => splitSqlStatements("SELECT $x$ open")).toThrow(/\$x\$/);
  });
});

describe("guardQuery", () => {
  it("wraps a query so a trailing comment cannot swallow the limit", () => {
    expect(guardQuery("SELECT 1 -- note", { maxRows: 5 })).toBe("SELECT * FROM (\nSELECT 1 -- note\n) AS result LIMIT 5");
    expect(guardQuery("select 1;")).toBe("SELECT * FROM (\nselect 1\n) AS result LIMIT 1000");
  });

  it("sees through every way of hiding a second statement", () => {
    const smuggled = [
      // an escape string that ends earlier than a naive reader thinks
      String.raw`SELECT E'\'' ) AS q; DROP TABLE t; SELECT * FROM (SELECT 1 /* ' */`,
      // a dollar sign that is part of an identifier, not a quote
      "SELECT 1 AS a$x$ ) AS q; DROP TABLE t; SELECT * FROM (SELECT 2 AS b$x$",
      // a dollar tag written with non-ASCII letters
      "SELECT $é$ ' $é$ ) AS q; DROP TABLE t; SELECT * FROM (SELECT $é$ ' $é$",
      // a line comment closed by a carriage return
      "SELECT 1 -- hidden\r ) AS q; DROP TABLE t; SELECT * FROM (SELECT 2",
      // a nested comment that closes later than its first terminator
      "SELECT 1 /* /* */ ; DROP TABLE t; -- */",
    ];
    expect(() => guardQuery(smuggled[0] as string)).toThrow(/single statement/);
    expect(() => guardQuery(smuggled[1] as string)).toThrow(/single statement/);
    expect(() => guardQuery(smuggled[2] as string)).toThrow(/single statement/);
    expect(() => guardQuery(smuggled[3] as string)).toThrow(/single statement/);
    // Here the DROP really is inside the comment, for PostgreSQL too: one harmless statement.
    expect(guardQuery(smuggled[4] as string)).toContain("SELECT 1 /* /* */ ; DROP TABLE t; -- */");
  });

  it("refuses a backslash before a closing quote, whose meaning depends on a server setting", () => {
    expect(() => guardQuery(String.raw`SELECT 'a\' AS x`)).toThrow(QueryRejectedError);
    expect(guardQuery(String.raw`SELECT 'a\\' AS x`)).toContain(String.raw`'a\\'`);
    expect(guardQuery(String.raw`SELECT * FROM t WHERE code ~ '^\d+$' AND name LIKE '%\_%'`)).toContain("LIKE");
    expect(guardQuery(String.raw`SELECT E'a\'b' AS x`)).toContain("E'");
  });
});
