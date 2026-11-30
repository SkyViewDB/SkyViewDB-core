import { describe, expect, it } from "vitest";
import { quoteIdentifier, quoteLiteral, toIdentifier, uuidv7 } from "../src/index.js";
import { fit, singular, uniqueName } from "../src/identifiers.js";

describe("toIdentifier", () => {
  it.each([
    ["unitPrice", "unit_price"],
    ["UnitPrice", "unit_price"],
    ["HTTPStatus", "http_status"],
    ["orderID", "order_id"],
    ["userIDs", "user_ids"],
    ["Unit Price (CAD)", "unit_price_cad"],
    ["Délai (jours)", "delai_jours"],
    ["_id", "_id"],
    ["__v", "_v"],
    ["$oid", "oid"],
    ["2ndLine", "_2nd_line"],
    ["already_snake", "already_snake"],
    ["  spaced  ", "spaced"],
  ])("%j → %s", (input, expected) => {
    expect(toIdentifier(input)).toBe(expected);
  });

  it("falls back when nothing usable is left", () => {
    expect(toIdentifier("")).toBe("field");
    expect(toIdentifier("???")).toBe("field");
    expect(toIdentifier("日本語", "collection")).toBe("collection");
  });

  it("keeps long names within PostgreSQL's limit and distinct from each other", () => {
    const a = toIdentifier(`${"a".repeat(80)}_one`);
    const b = toIdentifier(`${"a".repeat(80)}_two`);
    expect(a.length).toBe(63);
    expect(b.length).toBe(63);
    expect(a).not.toBe(b);
    expect(fit("short")).toBe("short");
  });
});

describe("uniqueName", () => {
  it("numbers a name that is taken", () => {
    const taken = new Set<string>();
    expect(uniqueName("total", taken)).toBe("total");
    expect(uniqueName("total", taken)).toBe("total_2");
    expect(uniqueName("total", taken)).toBe("total_3");
  });

  it("stays within the limit when numbering", () => {
    const taken = new Set<string>();
    const base = "x".repeat(63);
    expect(uniqueName(base, taken)).toBe(base);
    const second = uniqueName(base, taken);
    expect(second.length).toBe(63);
    expect(second.endsWith("_2")).toBe(true);
  });
});

describe("quoting", () => {
  it("leaves ordinary identifiers bare", () => {
    expect(quoteIdentifier("customer_id")).toBe("customer_id");
    expect(quoteIdentifier("position")).toBe("position");
  });

  it("quotes reserved words and anything unusual", () => {
    expect(quoteIdentifier("order")).toBe('"order"');
    expect(quoteIdentifier("user")).toBe('"user"');
    expect(quoteIdentifier("Mixed Case")).toBe('"Mixed Case"');
    expect(quoteIdentifier('say "hi"')).toBe('"say ""hi"""');
    expect(quoteIdentifier("x; DROP TABLE t")).toBe('"x; DROP TABLE t"');
  });

  it("escapes literals whatever the server's string setting", () => {
    expect(quoteLiteral("it's")).toBe("'it''s'");
    expect(quoteLiteral("a\\b")).toBe("E'a\\\\b'");
    expect(quoteLiteral("\\'; DROP TABLE t; --")).toBe("E'\\\\''; DROP TABLE t; --'");
  });

  it("refuses NUL characters", () => {
    expect(() => quoteIdentifier("a\u0000b")).toThrow();
    expect(() => quoteLiteral("a\u0000b")).toThrow();
  });
});

describe("singular", () => {
  it.each([
    ["customers", "customer"],
    ["categories", "category"],
    ["statuses", "status"],
    ["boxes", "box"],
    ["class", "class"],
    ["person", "person"],
  ])("%s → %s", (input, expected) => {
    expect(singular(input)).toBe(expected);
  });
});

describe("uuidv7", () => {
  it("produces valid version 7 UUIDs", () => {
    expect(uuidv7()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("sorts in creation order, even within one millisecond", () => {
    const ids = Array.from({ length: 20_000 }, () => uuidv7());
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
