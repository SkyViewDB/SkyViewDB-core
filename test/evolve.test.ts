import { describe, expect, it } from "vitest";
import { describeSchema, evolveSchema, inferSchema } from "../src/index.js";

describe("evolveSchema", () => {
  it("changes nothing for documents that already fit", () => {
    const documents = { orders: [{ id: 1, total: 10.5, tags: ["a"], geo: { lat: 1.5 }, items: [{ sku: "A" }] }] };
    const schema = inferSchema(documents);
    const evolution = evolveSchema(schema, documents);
    expect(evolution).toEqual({ schema, statements: [], conflicts: [] });
    expect(evolution.schema).not.toBe(schema);
  });

  it("never mutates the schema it is given", () => {
    const schema = inferSchema({ orders: [{ id: 1, total: 10 }] });
    const snapshot = structuredClone(schema);
    evolveSchema(schema, { orders: [{ id: 2, total: "many", extra: [{ a: 1 }] }] });
    expect(schema).toEqual(snapshot);
  });

  it("learns nothing from nulls, absent keys and empty arrays", () => {
    const schema = inferSchema({ rows: [{ id: 1, n: 1, tags: ["a"], parts: [{ p: 1 }], blob: { k: [1, "a"] } }] });
    const evolution = evolveSchema(schema, { rows: [{ id: 2, n: null, tags: [], parts: [], blob: null }, { id: 3 }] });
    expect(evolution.conflicts).toEqual([]);
    expect(evolution.statements).toEqual([
      "ALTER TABLE rows ALTER COLUMN n DROP NOT NULL",
      "ALTER TABLE rows ALTER COLUMN tags DROP NOT NULL",
      "ALTER TABLE rows ALTER COLUMN blob_k DROP NOT NULL",
    ]);
  });

  it("widens within a family before falling back to jsonb", () => {
    const schema = inferSchema({
      rows: [{ id: 1, a: 1, b: 1, c: "2026-01-01", d: "0b8f5c1e-7f0a-4c57-9d3e-2f6f3c1a9b10", e: [1], f: true, g: 1.5 }],
    });
    const { statements } = evolveSchema(schema, {
      rows: [{ id: 2, a: 5_000_000_000, b: 0.5, c: "2026-01-01T10:00:00Z", d: "plain", e: [2.5], f: "yes", g: 2 }],
    });
    expect(statements).toEqual([
      "ALTER TABLE rows ALTER COLUMN a TYPE bigint USING a::bigint",
      "ALTER TABLE rows ALTER COLUMN b TYPE numeric USING b::numeric",
      "ALTER TABLE rows ALTER COLUMN c TYPE text USING c::text",
      "ALTER TABLE rows ALTER COLUMN d TYPE text USING d::text",
      "ALTER TABLE rows ALTER COLUMN e TYPE numeric[] USING e::numeric[]",
      "ALTER TABLE rows ALTER COLUMN f TYPE jsonb USING to_jsonb(f)",
    ]);
  });

  it("keeps a double precision column as it is for any number", () => {
    const options = { decimalType: "double precision" } as const;
    const schema = inferSchema({ rows: [{ id: 1, ratio: 0.5 }] }, options);
    expect(evolveSchema(schema, { rows: [{ id: 2, ratio: 7 }] }).statements).toEqual([]);
    expect(evolveSchema(schema, { rows: [{ id: 2, ratio: 0.25 }] }, options).statements).toEqual([]);
  });

  it("adds new fields as nullable columns, with unique names", () => {
    const schema = inferSchema({ rows: [{ id: 1, unit_price: 1 }] });
    const evolution = evolveSchema(schema, { rows: [{ id: 2, unit_price: 2, unitPrice: 3, row_id: "x", flags: [] }] });
    expect(evolution.statements).toEqual([
      "ALTER TABLE rows ADD COLUMN unit_price_2 integer",
      "ALTER TABLE rows ADD COLUMN row_id text",
      "ALTER TABLE rows ADD COLUMN flags jsonb",
    ]);
    const added = evolution.schema.tables[0]?.columns.slice(2) ?? [];
    expect(added.every((column) => column.nullable && column.kind === "field")).toBe(true);
  });

  it("reports what it cannot migrate, and leaves that part alone", () => {
    const schema = inferSchema({
      customers: [{ id: 1 }],
      orders: [{ id: 1, customer_id: 1, geo: { lat: 1.5 }, items: [{ sku: "A" }] }],
    });
    const evolution = evolveSchema(schema, {
      orders: [
        { id: "ORD-2", customer_id: "c-1", geo: "51.0,-114.0", items: ["A", "B"] },
        { customer_id: 1, geo: { lat: 2 }, items: [] },
      ],
    });
    expect(evolution.conflicts).toEqual([
      'orders.id: the key of "orders" is missing or null in some new documents',
      'orders.id: "orders.id" is a key of type integer, but new documents hold strings that need jsonb',
      'orders.customer_id: "orders.customer_id" is a key of type integer, but new documents hold numbers and strings that need jsonb',
      "orders.geo: the schema stores an object here, but new documents hold strings and objects",
      "orders.items: the schema stores an array of objects here, but new documents hold arrays",
    ]);
    expect(evolution.statements).toEqual([]);
    expect(evolution.schema).toEqual(schema);
  });

  it("stores an object in a column that was a scalar by turning it into jsonb", () => {
    const schema = inferSchema({ rows: [{ id: 1, owner: "ana" }] });
    const { statements, conflicts } = evolveSchema(schema, { rows: [{ id: 2, owner: { name: "ana", team: 4 } }] });
    expect(conflicts).toEqual([]);
    expect(statements).toEqual(["ALTER TABLE rows ALTER COLUMN owner TYPE jsonb USING to_jsonb(owner)"]);
  });

  it("honours the json option for new fields", () => {
    const schema = inferSchema({ events: [{ id: 1 }] });
    const { statements } = evolveSchema(
      schema,
      { events: [{ id: 2, payload: { a: 1 }, parts: [{ b: 1 }] }] },
      { json: ["events.payload", "events.parts"] },
    );
    expect(statements).toEqual([
      "ALTER TABLE events ADD COLUMN payload jsonb",
      "ALTER TABLE events ADD COLUMN parts jsonb",
    ]);
  });
});

describe("describeSchema", () => {
  it("lists tables, columns, keys, relationships and the JSON each column came from", () => {
    const schema = inferSchema({
      customers: [{ id: 1, name: "Northline" }],
      orders: [
        { id: 10, customerId: 1, total: 12.5, shipping: { city: "Calgary" }, items: [{ sku: "A", qty: 2 }] },
        { id: 11, customerId: 1, total: 8, items: [] },
      ],
    });
    expect(describeSchema(schema)).toBe(
      [
        'customers: one row per document in "customers"',
        "  id integer (primary key)",
        "  name text",
        "",
        'orders: one row per document in "orders"',
        "  id integer (primary key)",
        '  customer_id integer (references customers.id; JSON "customerId")',
        "  total numeric",
        '  shipping_city text (nullable; JSON "shipping.city")',
        "",
        'orders_items: one row per element of "items" in orders',
        "  row_id uuid (primary key, generated)",
        "  orders_id integer (references orders.id)",
        "  position integer (index in the parent array, from 0)",
        "  sku text",
        "  qty integer",
      ].join("\n"),
    );
  });
});
