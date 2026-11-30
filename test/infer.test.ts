import { describe, expect, it } from "vitest";
import { inferSchema, type Column, type Schema, type Table } from "../src/index.js";

function table(schema: Schema, name: string): Table {
  const found = schema.tables.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no table ${name}; have ${schema.tables.map((t) => t.name).join(", ")}`);
  return found;
}

function column(schema: Schema, tableName: string, name: string): Column {
  const found = table(schema, tableName).columns.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no column ${tableName}.${name}`);
  return found;
}

function types(schema: Schema, tableName: string): Record<string, string> {
  return Object.fromEntries(
    table(schema, tableName).columns.map((c) => [c.name, c.nullable ? `${c.type}?` : c.type]),
  );
}

describe("column types", () => {
  it("picks the narrowest type that holds every value", () => {
    const schema = inferSchema({
      samples: [
        {
          id: 1,
          flag: true,
          small: 12,
          big: 3_000_000_000,
          price: 9.75,
          mixed_numbers: 4,
          name: "Ada",
          code: "00123",
          uuid_ref: "0b8f5c1e-7f0a-4c57-9d3e-2f6f3c1a9b10",
          day: "2026-03-20",
          local: "2026-03-20T08:30:00",
          instant: "2026-03-20T08:30:00Z",
          shifted: "2026-03-20 08:30:00.123+02:00",
          not_a_date: "2026-02-30",
          text_or_number: "n/a",
        },
        {
          id: 2,
          flag: false,
          small: -7,
          big: 5,
          price: 10,
          mixed_numbers: 2.5,
          name: "Grace",
          code: "A-77",
          uuid_ref: "5E0C2F6A-91B4-4A0E-8A57-64C8F3B2D7E1",
          day: "2024-02-29",
          local: "2026-03-21T09:00",
          instant: "2026-03-21T09:00:00+00:00",
          shifted: "2026-03-21T10:00:00-0700",
          not_a_date: "2026-03-01",
          text_or_number: 12,
        },
      ],
    });

    expect(types(schema, "samples")).toEqual({
      id: "integer",
      flag: "boolean",
      small: "integer",
      big: "bigint",
      price: "numeric",
      mixed_numbers: "numeric",
      name: "text",
      code: "text",
      uuid_ref: "uuid",
      day: "date",
      local: "timestamp",
      instant: "timestamptz",
      shifted: "timestamptz",
      not_a_date: "text",
      text_or_number: "jsonb",
    });
  });

  it("keeps digit strings as text, so leading zeros survive", () => {
    const schema = inferSchema({ sites: [{ zip: "02134" }, { zip: "90210" }] });
    expect(column(schema, "sites", "zip").type).toBe("text");
  });

  it("marks a column nullable when a value is null or the key is absent", () => {
    const schema = inferSchema({
      rows: [
        { a: 1, b: 1, c: 1, d: null },
        { a: 2, b: null, d: null },
      ],
    });
    expect(types(schema, "rows")).toMatchObject({ a: "integer", b: "integer?", c: "integer?", d: "jsonb?" });
  });

  it("reads NaN and Infinity as null, as JSON does", () => {
    const schema = inferSchema({ rows: [{ v: 1.5 }, { v: Number.NaN }, { v: Number.POSITIVE_INFINITY }] });
    expect(types(schema, "rows")).toMatchObject({ v: "numeric?" });
  });

  it("accepts JavaScript dates and bigints", () => {
    const schema = inferSchema({
      rows: [{ at: new Date("2026-01-02T03:04:05Z"), n: 9007199254740993n, huge: 2n ** 70n, small: 5n }],
    });
    expect(types(schema, "rows")).toMatchObject({
      at: "timestamptz",
      n: "bigint",
      huge: "numeric",
      small: "integer",
    });
  });

  it("honours the options", () => {
    const documents = { rows: [{ day: "2026-03-20", ratio: 0.5, tags: [{ k: 1 }] }] };
    const schema = inferSchema(documents, {
      detectFormats: false,
      decimalType: "double precision",
      childTables: false,
    });
    expect(types(schema, "rows")).toMatchObject({ day: "text", ratio: "double precision", tags: "jsonb" });
    expect(schema.tables).toHaveLength(1);
    expect(() => inferSchema(documents, { flattenDepth: -1 })).toThrow(TypeError);
  });
});

describe("nested values", () => {
  it("flattens objects to the configured depth and keeps deeper ones as jsonb", () => {
    const documents = { rows: [{ id: 1, a: { b: { c: { d: 1 } }, x: "y" } }] };
    expect(types(inferSchema(documents), "rows")).toEqual({ id: "integer", a_b_c: "jsonb", a_x: "text" });
    expect(types(inferSchema(documents, { flattenDepth: 0 }), "rows")).toEqual({ id: "integer", a: "jsonb" });
    expect(types(inferSchema(documents, { flattenDepth: 3 }), "rows")).toEqual({
      id: "integer",
      a_b_c_d: "integer",
      a_x: "text",
    });
  });

  it("records the JSON path each column came from", () => {
    const schema = inferSchema({ rows: [{ id: 1, shippingAddress: { zipCode: "T2P" } }] });
    expect(column(schema, "rows", "shipping_address_zip_code").path).toEqual(["shippingAddress", "zipCode"]);
  });

  it("makes every column of an optional object nullable", () => {
    const schema = inferSchema({ rows: [{ id: 1, geo: { lat: 1.5, lng: 2.5 } }, { id: 2 }] });
    expect(types(schema, "rows")).toEqual({ id: "integer", geo_lat: "numeric?", geo_lng: "numeric?" });
  });

  it("stores objects whose keys are data as jsonb", () => {
    const byDay = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`2026-01-${i + 1}`, i]));
    const schema = inferSchema({ rows: [{ id: 1, byDay, empty: {} }] });
    expect(types(schema, "rows")).toEqual({ id: "integer", by_day: "jsonb", empty: "jsonb" });
  });

  it("keeps paths listed in `json` as jsonb without looking inside", () => {
    const schema = inferSchema(
      { events: [{ id: 1, payload: { kind: "a", n: 1 }, lines: [{ raw: { x: 1 } }] }] },
      { json: ["events.payload", "events.lines.raw"] },
    );
    expect(types(schema, "events")).toEqual({ id: "integer", payload: "jsonb" });
    expect(types(schema, "events_lines")).toMatchObject({ raw: "jsonb" });
  });

  it("turns arrays of scalars into array columns", () => {
    const schema = inferSchema({
      rows: [
        { tags: ["a", "b"], scores: [1, 2.5], days: ["2026-01-01"], gaps: [1, null], none: [], mixed: [1, "a"] },
        { tags: [], scores: [3], days: [], gaps: [], none: [], mixed: [] },
      ],
    });
    expect(types(schema, "rows")).toMatchObject({
      tags: "text[]",
      scores: "numeric[]",
      days: "date[]",
      gaps: "integer[]",
      none: "jsonb",
      mixed: "jsonb",
    });
  });

  it("turns arrays of objects into child tables that point at their parent", () => {
    const schema = inferSchema({
      orders: [
        { id: 10, items: [{ sku: "A", qty: 2, lots: [{ n: 1 }] }, { sku: "B", qty: 1 }] },
        { id: 11, items: [] },
      ],
    });
    expect(schema.tables.map((t) => t.name)).toEqual(["orders", "orders_items", "orders_items_lots"]);

    const items = table(schema, "orders_items");
    expect(items).toMatchObject({ collection: "orders", parent: "orders", path: ["items"], primaryKey: "row_id" });
    expect(items.columns.map((c) => [c.name, c.kind, c.type, c.nullable])).toEqual([
      ["row_id", "key", "uuid", false],
      ["orders_id", "parent", "integer", false],
      ["position", "position", "integer", false],
      ["sku", "field", "text", false],
      ["qty", "field", "integer", false],
    ]);
    expect(column(schema, "orders_items", "orders_id").references).toEqual({ table: "orders", column: "id" });

    const lots = table(schema, "orders_items_lots");
    expect(lots.parent).toBe("orders_items");
    expect(column(schema, "orders_items_lots", "orders_items_row_id").references).toEqual({
      table: "orders_items",
      column: "row_id",
    });
  });

  it("finds child tables inside flattened objects", () => {
    const schema = inferSchema({ jobs: [{ id: 1, plan: { steps: [{ name: "pour" }] } }] });
    expect(table(schema, "jobs_plan_steps")).toMatchObject({ parent: "jobs", path: ["plan", "steps"] });
  });

  it("keeps structural column names clear of document fields", () => {
    const schema = inferSchema({ lists: [{ id: 1, entries: [{ position: "left", row_id: "r1", lists_id: 9 }] }] });
    expect(table(schema, "lists_entries").columns.map((c) => [c.name, c.kind])).toEqual([
      ["row_id_2", "key"],
      ["lists_id_2", "parent"],
      ["position_2", "position"],
      ["position", "field"],
      ["row_id", "field"],
      ["lists_id", "field"],
    ]);
  });
});

describe("keys", () => {
  it("uses an identifier the documents already carry", () => {
    expect(inferSchema({ a: [{ id: 1 }, { id: 2 }] }).tables[0]?.primaryKey).toBe("id");
    expect(inferSchema({ a: [{ _id: "x" }, { _id: "y" }] }).tables[0]?.primaryKey).toBe("_id");
    expect(inferSchema({ invoices: [{ invoiceId: 7 }, { invoiceId: 8 }] }).tables[0]?.primaryKey).toBe("invoice_id");
  });

  it("puts the key column first", () => {
    const schema = inferSchema({ a: [{ name: "x", id: 1 }] });
    expect(schema.tables[0]?.columns.map((c) => c.name)).toEqual(["id", "name"]);
  });

  it("generates a key when the identifier repeats, is missing somewhere, or is not a simple value", () => {
    for (const documents of [
      [{ id: 1 }, { id: 1 }],
      [{ id: 1 }, { name: "x" }],
      [{ id: 1 }, { id: null }],
      [{ id: 1.5 }, { id: 2.5 }],
      [{ id: { a: 1 } }],
      [{ name: "only" }],
    ]) {
      const schema = inferSchema({ a: documents });
      const key = schema.tables[0]?.columns[0];
      expect(key).toMatchObject({ name: schema.tables[0]?.primaryKey, kind: "key", type: "uuid", nullable: false });
    }
  });

  it("requires a child identifier to be unique across all parents", () => {
    const unique = inferSchema({ o: [{ id: 1, lines: [{ id: 1 }, { id: 2 }] }, { id: 2, lines: [{ id: 3 }] }] });
    expect(table(unique, "o_lines").primaryKey).toBe("id");
    const repeated = inferSchema({ o: [{ id: 1, lines: [{ id: 1 }] }, { id: 2, lines: [{ id: 1 }] }] });
    expect(table(repeated, "o_lines").primaryKey).toBe("row_id");
  });
});

describe("references", () => {
  const documents = {
    orders: [
      { id: 1, customerId: 10, category_id: "tools", site: { id: 7 }, vendor_id: 99 },
      { id: 2, customerId: 11, category_id: "steel", site: { id: 7 }, vendor_id: 98 },
    ],
    customers: [{ id: 10 }, { id: 11 }, { id: 12 }],
    categories: [{ id: "tools" }, { id: "steel" }],
    sites: [{ id: 7 }],
    vendors: [{ id: 1 }],
  };

  it("links a column to the collection it is named after when every value exists there", () => {
    const schema = inferSchema(documents);
    expect(column(schema, "orders", "customer_id").references).toEqual({ table: "customers", column: "id" });
    expect(column(schema, "orders", "category_id").references).toEqual({ table: "categories", column: "id" });
    expect(column(schema, "orders", "site_id").references).toEqual({ table: "sites", column: "id" });
  });

  it("does not link when a value has no match", () => {
    expect(column(inferSchema(documents), "orders", "vendor_id").references).toBeUndefined();
  });

  it("does not link across key types", () => {
    const schema = inferSchema({ orders: [{ id: 1, customer_id: "10" }], customers: [{ id: 10 }] });
    expect(column(schema, "orders", "customer_id").references).toBeUndefined();
  });

  it("can be switched off", () => {
    const schema = inferSchema(documents, { detectReferences: false });
    expect(column(schema, "orders", "customer_id").references).toBeUndefined();
  });

  it("orders tables so referenced ones come first", () => {
    const names = inferSchema(documents).tables.map((t) => t.name);
    expect(names.indexOf("customers")).toBeLessThan(names.indexOf("orders"));
    expect(names.indexOf("categories")).toBeLessThan(names.indexOf("orders"));
  });

  it("defers a reference that closes a cycle", () => {
    const schema = inferSchema({
      teams: [{ id: 1, lead_id: 5 }],
      leads: [{ id: 5, team_id: 1 }],
    });
    const deferred = schema.tables.flatMap((t) => t.columns).filter((c) => c.references?.deferred);
    const immediate = schema.tables.flatMap((t) => t.columns).filter((c) => c.references && !c.references.deferred);
    expect(deferred).toHaveLength(1);
    expect(immediate).toHaveLength(1);
  });
});

describe("input", () => {
  it("gives every collection a table, with distinct names", () => {
    const schema = inferSchema({ "Purchase Orders": [{ id: 1 }], purchase_orders: [{ id: 1 }], "": [] });
    expect(schema.tables.map((t) => [t.name, t.collection])).toEqual([
      ["purchase_orders", "Purchase Orders"],
      ["purchase_orders_2", "purchase_orders"],
      ["collection", ""],
    ]);
  });

  it("rejects collections and documents of the wrong shape", () => {
    expect(() => inferSchema({ a: "nope" as unknown as unknown[] })).toThrow(/must be an array/);
    expect(() => inferSchema({ a: [1] })).toThrow(/a\[0\] must be an object, got a number/);
    expect(() => inferSchema({ a: [{ ok: 1 }, null] })).toThrow(/a\[1\] must be an object, got null/);
  });

  it("does not depend on document order", () => {
    const a = { id: 1, n: 1, s: "x", o: { k: 1 } };
    const b = { id: 2, n: 2.5, s: "2026-01-01", o: { k: "v" } };
    const forward = inferSchema({ rows: [a, b] });
    const backward = inferSchema({ rows: [b, a] });
    expect(types(forward, "rows")).toEqual(types(backward, "rows"));
  });

  it("returns plain data that survives JSON", () => {
    const schema = inferSchema({ orders: [{ id: 1, items: [{ sku: "A" }] }] });
    expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
  });
});
