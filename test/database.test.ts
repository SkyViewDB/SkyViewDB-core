/**
 * Everything in this file runs against a real PostgreSQL (embedded through PGlite): the DDL is executed,
 * documents are loaded, and what comes back is compared with what went in.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  evolveSchema,
  guardQuery,
  inferSchema,
  QueryRejectedError,
  SchemaError,
  SchemaMismatchError,
  toDDL,
  toInserts,
  toJsonQuery,
  type Collections,
  type InferOptions,
} from "../src/index.js";
import { TestDatabase } from "./helpers.js";

let database: TestDatabase;

beforeAll(async () => {
  database = await TestDatabase.start();
});
beforeEach(async () => {
  await database.reset();
});
afterAll(async () => {
  await database.stop();
});

/** Infers, creates, loads, and returns the schema. */
async function store(collections: Collections, options?: InferOptions) {
  const schema = inferSchema(collections, options);
  await database.run(toDDL(schema));
  await database.load(toInserts(schema, collections));
  return schema;
}

const RESERVED =
  "all analyse analyze and any array as asc asymmetric authorization binary both case cast check collate " +
  "collation column concurrently constraint create cross current_catalog current_date current_role " +
  "current_schema current_time current_timestamp current_user default deferrable desc distinct do else end " +
  "except false fetch for foreign freeze from full grant group having ilike in initially inner intersect into " +
  "is isnull join lateral leading left like limit localtime localtimestamp natural not notnull null offset on " +
  "only or order outer overlaps placing primary references returning right select session_user similar some " +
  "symmetric system_user table tablesample then to trailing true union unique user using variadic verbose " +
  "when where window with";

/** Keywords PostgreSQL allows as names but treats specially elsewhere, plus everyday words that are also keywords. */
const AWKWARD =
  "between bigint bit boolean char character coalesce dec decimal exists extract float greatest grouping inout " +
  "int integer interval json json_array json_object json_table least national nchar none normalize nullif " +
  "numeric out overlay position precision real row setof smallint substring time timestamp treat trim values " +
  "varchar xmlelement xmltable name type date key value text year month day status comment data role level " +
  "document result r k t t1 excluded";

describe("round trip", () => {
  it("returns the documents that were stored", async () => {
    const collections = {
      customers: [
        { id: 1, name: "Northline Builders", contact: { email: "ops@northline.example", phone: null } },
        { id: 2, name: "Ridgeway Mining", contact: { email: "it@ridgeway.example", phone: "+1 555 0100" } },
      ],
      orders: [
        {
          id: 100,
          customerId: 1,
          due: "2026-03-20",
          total: 1840.5,
          paid: false,
          tags: ["rush", "site-7"],
          shipping: { city: "Calgary", geo: { lat: 51.04, lng: -114.07 } },
          items: [
            { sku: "RB-16", qty: 120, unitPrice: 9.75, notes: [{ by: "ana", text: "check length" }] },
            { sku: "CM-40", qty: 12, unitPrice: 55.875, notes: [] },
          ],
          extra: { source: "portal", anything: [1, "two", { three: 3 }, null] },
        },
        {
          id: 101,
          customerId: 2,
          due: "2026-04-01",
          total: 310,
          paid: true,
          tags: [],
          shipping: { city: "Sudbury", geo: { lat: 46.49, lng: -80.99 } },
          items: [],
          extra: { source: "email", anything: "free text" },
        },
      ],
    };
    const schema = await store(collections);

    expect(await database.documents(toJsonQuery(schema, "orders"))).toEqual(collections.orders);
    expect(await database.documents(toJsonQuery(schema, "customers"))).toEqual(collections.customers);
  });

  it("keeps values exact across every column type", async () => {
    const collections = {
      samples: [
        {
          id: 1,
          flag: true,
          big: 9_007_199_254_740_991,
          amount: 0.1,
          tiny: 1e-7,
          large: 1.5e21,
          negative: -42,
          uuid_value: "0b8f5c1e-7f0a-4c57-9d3e-2f6f3c1a9b10",
          day: "2024-02-29",
          local: "2026-03-20T08:30:00",
          text: "quotes ' \" backslash \\ unicode ✓ emoji 🚧\nnew line",
          empty: "",
          numbers: [1, 2, 3],
          decimals: [0.5, null, 2.25],
          words: ["a,b", 'c"d', "e\\f", "", "NULL"],
          days: ["2026-01-01", "2026-12-31"],
          anything: { nested: [true, null, { deep: "x" }], text: "plain" },
        },
        {
          id: 2,
          flag: false,
          big: -9_007_199_254_740_991,
          amount: 0.2,
          tiny: 0,
          large: 1,
          negative: 0,
          uuid_value: "5e0c2f6a-91b4-4a0e-8a57-64c8f3b2d7e1",
          day: "1999-12-31",
          local: "2026-03-21T09:00:00.25",
          text: "second",
          empty: "",
          numbers: [],
          decimals: [],
          words: [],
          days: [],
          anything: "just a string",
        },
      ],
    };
    const schema = await store(collections);
    expect(await database.documents(toJsonQuery(schema, "samples"))).toEqual(collections.samples);

    // Decimal arithmetic stays exact in SQL: 0.1 + 0.2 is 0.3, not 0.30000000000000004.
    expect(await database.rows("SELECT sum(amount)::text AS total FROM samples")).toEqual([{ total: "0.3" }]);
  });

  it("normalises timestamps with a zone to the session time zone", async () => {
    const schema = await store({
      events: [
        { id: 1, at: "2026-03-02T09:15:00Z" },
        { id: 2, at: "2026-03-03T16:40:00+01:00" },
        { id: 3, at: "2026-03-03 16:40:00.5-0700" },
      ],
    });
    expect(await database.documents(toJsonQuery(schema, "events"))).toEqual([
      { id: 1, at: "2026-03-02T09:15:00+00:00" },
      { id: 2, at: "2026-03-03T15:40:00+00:00" },
      { id: 3, at: "2026-03-03T23:40:00.5+00:00" },
    ]);
  });

  it("stores JavaScript dates and bigints", async () => {
    const schema = await store({
      rows: [{ id: 1, at: new Date("2026-01-02T03:04:05.678Z"), n: 9007199254740993n, payload: { at: new Date(0), n: 5n } }],
    });
    expect(await database.rows("SELECT n::text AS n, at = '2026-01-02T03:04:05.678Z' AS same FROM rows")).toEqual([
      { n: "9007199254740993", same: true },
    ]);
    expect(schema.tables[0]?.columns.find((c) => c.name === "payload_at")?.type).toBe("timestamptz");
  });

  it("reads absent values back as null, and absent arrays of objects as empty", async () => {
    const schema = await store({
      rows: [
        { id: 1, note: "x", geo: { lat: 1.5, lng: 2.5 }, parts: [{ n: 1 }] },
        { id: 2 },
        { id: 3, note: null, geo: null, parts: [] },
      ],
    });
    expect(await database.documents(toJsonQuery(schema, "rows"))).toEqual([
      { id: 1, note: "x", geo: { lat: 1.5, lng: 2.5 }, parts: [{ n: 1 }] },
      { id: 2, note: null, geo: null, parts: [] },
      { id: 3, note: null, geo: null, parts: [] },
    ]);
  });

  it("keeps documents without an identifier in the order they were given", async () => {
    const lines = Array.from({ length: 2500 }, (_, index) => ({ line: index, text: `entry ${index}` }));
    const schema = await store({ log: lines });
    expect(schema.tables[0]?.primaryKey).toBe("row_id");
    expect(await database.documents(toJsonQuery(schema, "log"))).toEqual(lines);
  });

  it("keeps nested rows in order, at every level", async () => {
    const collections = {
      plans: [
        {
          id: 1,
          phases: Array.from({ length: 12 }, (_, p) => ({
            name: `phase ${p}`,
            tasks: Array.from({ length: 11 }, (_, t) => ({ label: `task ${p}.${t}`, hours: [t, t + 0.5] })),
          })),
        },
      ],
    };
    const schema = await store(collections);
    expect(schema.tables.map((t) => t.name)).toEqual(["plans", "plans_phases", "plans_phases_tasks"]);
    expect(await database.documents(toJsonQuery(schema, "plans"))).toEqual(collections.plans);
    // A nested table can be read on its own.
    expect(await database.documents(toJsonQuery(schema, "plans_phases_tasks", { limit: 2 }))).toEqual([
      { label: "task 0.0", hours: [0, 0.5] },
      { label: "task 0.1", hours: [1, 1.5] },
    ]);
  });

  it("handles any key a JSON document can have", async () => {
    const document: Record<string, unknown> = { id: 1 };
    for (const word of `${RESERVED} ${AWKWARD}`.split(" ")) document[word] = word.length;
    Object.assign(document, {
      "with space": 1,
      "quote'd": 2,
      'double"quoted': 3,
      "back\\slash": 4,
      "semi;colon": 5,
      "émoji 🚧": 6,
      camelCase: 7,
      camel_case: 8,
      "": 9,
      "123": 10,
      constructor: 11,
      toString: 12,
      [`${"long".repeat(30)}A`]: 13,
      [`${"long".repeat(30)}B`]: 14,
    });
    const collections = {
      order: [{ ...document, select: [{ from: 1, where: { group: "g", by: null }, values: [{ position: "p" }] }] }],
      user: [{ id: 1, table: "t" }],
    };
    const schema = await store(collections);
    expect(await database.documents(toJsonQuery(schema, "order"))).toEqual(collections.order);
    expect(await database.documents(toJsonQuery(schema, "user"))).toEqual(collections.user);
  });

  it("treats keys that are special in JavaScript as plain data", async () => {
    const parsed = JSON.parse(
      '{"id": 1, "__proto__": {"polluted": true}, "hasOwnProperty": "x", "nested": {"__proto__": 5, "constructor": {"prototype": 1}}}',
    ) as Record<string, unknown>;
    const schema = await store({ rows: [parsed] });
    const [document] = await database.documents(toJsonQuery(schema, "rows"));
    expect(JSON.stringify(document)).toBe(
      '{"id":1,"nested":{"__proto__":5,"constructor":{"prototype":1}},"__proto__":{"polluted":true},"hasOwnProperty":"x"}',
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("refuses text PostgreSQL cannot hold", () => {
    const schema = inferSchema({ rows: [{ id: 1, text: "fine" }] });
    expect(() => toInserts(schema, { rows: [{ id: 2, text: "nul\u0000byte" }] })).toThrow(/NUL character/);
    expect(() => toInserts(schema, { rows: [{ id: 2, text: "half \ud83d pair" }] })).toThrow(/unpaired surrogate/);
    expect(toInserts(schema, { rows: [{ id: 2, text: "whole 🚧 pair" }] })).toHaveLength(1);
  });

  it("steers clear of names PostgreSQL keeps for itself", async () => {
    const collections = {
      // An unqualified "pg_class" would resolve to the system catalog, not to a table of ours.
      pg_class: [{ id: 1, relname: "mine" }],
      boxes: [{ id: 1, xmin: 0, xmax: 10.5, ctid: "c", tableoid: 7, cmin: 1, cmax: 2, corners: [{ xmin: 1, ctid: 2 }] }],
    };
    const schema = await store(collections);
    expect(schema.tables.map((t) => t.name)).toEqual(["_pg_class", "boxes", "boxes_corners"]);
    expect(schema.tables[1]?.columns.map((c) => c.name)).toEqual([
      "id",
      "xmin_2",
      "xmax_2",
      "ctid_2",
      "tableoid_2",
      "cmin_2",
      "cmax_2",
    ]);
    expect(await database.documents(toJsonQuery(schema, "pg_class"))).toEqual(collections.pg_class);
    expect(await database.documents(toJsonQuery(schema, "boxes"))).toEqual(collections.boxes);

    const next = { boxes: [{ id: 2, xmin: 1, xmax: 2, ctid: "d", tableoid: 8, cmin: 1, cmax: 2, corners: [], oid: 5 }] };
    const evolution = evolveSchema(schema, { ...next, pg_type: [{ id: 1 }] });
    expect(evolution.statements).toEqual([
      "ALTER TABLE boxes ADD COLUMN oid integer",
      "CREATE TABLE _pg_type (\n  id integer PRIMARY KEY\n)",
    ]);
    await database.run(evolution.statements);
    await database.load(toInserts(evolution.schema, next));
  });

  it("keeps table and index names apart", async () => {
    const collections = {
      c: [{ id: 1 }],
      b_c: [{ id: 1 }],
      a_b: [{ id: 1, c_id: 1 }],
      a: [{ id: 1, b_c_id: 1 }],
      // A collection named like another table's primary key index, and like one of its indexes.
      a_pkey: [{ id: 1 }],
      a_b_c_id_idx: [{ id: 1 }],
    };
    const schema = await store(collections);
    const indexes = toDDL(schema).filter((statement) => statement.startsWith("CREATE INDEX"));
    expect(indexes).toEqual([
      "CREATE INDEX a_b_c_id_idx_2 ON a_b (c_id)",
      "CREATE INDEX a_b_c_id_idx_3 ON a (b_c_id)",
    ]);

    // Adding tables later neither renames those indexes nor reuses their names.
    const evolution = evolveSchema(schema, { a_b_c_id_idx_2: [{ id: 1, parts: [{ n: 1 }] }], c_pkey: [{ id: 1 }] });
    expect(evolution.schema.tables.slice(-3).map((t) => t.name)).toEqual([
      "a_b_c_id_idx_2_2",
      "a_b_c_id_idx_2_2_parts",
      "c_pkey_2",
    ]);
    await database.run(evolution.statements);
    expect(toDDL(evolution.schema).filter((statement) => statement.startsWith("CREATE INDEX")).slice(0, 2)).toEqual(indexes);
  });

  it("reassembles documents wider than one function call allows", async () => {
    const wide = Object.fromEntries(Array.from({ length: 180 }, (_, i) => [`field_${i}`, i]));
    const collections = { wide: [{ id: 1, ...wide, nested: { ...wide } }] };
    const schema = await store(collections, { json: [] });
    expect(schema.tables[0]?.columns).toHaveLength(182);
    expect(await database.documents(toJsonQuery(schema, "wide"))).toEqual([{ id: 1, ...wide, nested: wide }]);
  });

  it("filters and limits", async () => {
    const schema = await store({ orders: [1, 2, 3, 4, 5].map((id) => ({ id, total: id * 10 })) });
    const query = toJsonQuery(schema, "orders", { where: "t.total >= $1", limit: 2 });
    expect(await database.documents(query, [30])).toEqual([
      { id: 3, total: 30 },
      { id: 4, total: 40 },
    ]);
    expect(() => toJsonQuery(schema, "orders", { limit: -1 })).toThrow(TypeError);
    expect(() => toJsonQuery(schema, "missing")).toThrow(SchemaError);
  });
});

describe("relational result", () => {
  it("enforces the relationships it found", async () => {
    const collections = {
      customers: [{ id: 1, name: "Northline" }],
      orders: [{ id: 10, customer_id: 1, items: [{ sku: "A" }] }],
    };
    const schema = await store(collections);

    await expect(database.load(toInserts(schema, { orders: [{ id: 11, customer_id: 999, items: [] }] }))).rejects.toThrow(
      /foreign key/i,
    );
    await expect(database.load(toInserts(schema, { orders: [{ id: 10, customer_id: 1, items: [] }] }))).rejects.toThrow(
      /duplicate key/i,
    );
    // Nested rows go with their document.
    await database.run(["DELETE FROM orders WHERE id = 10"]);
    expect(await database.rows("SELECT count(*)::int AS n FROM orders_items")).toEqual([{ n: 0 }]);
  });

  it("answers ordinary SQL across collections", async () => {
    await store({
      customers: [
        { id: 1, name: "Northline" },
        { id: 2, name: "Ridgeway" },
      ],
      orders: [
        { id: 10, customer_id: 1, items: [{ sku: "A", qty: 2, price: 10 }, { sku: "B", qty: 1, price: 5.5 }] },
        { id: 11, customer_id: 2, items: [{ sku: "A", qty: 4, price: 10 }] },
      ],
    });
    const rows = await database.rows(`
      SELECT c.name, sum(i.qty * i.price)::float8 AS revenue
      FROM customers c
      JOIN orders o ON o.customer_id = c.id
      JOIN orders_items i ON i.orders_id = o.id
      GROUP BY c.name ORDER BY c.name`);
    expect(rows).toEqual([
      { name: "Northline", revenue: 25.5 },
      { name: "Ridgeway", revenue: 40 },
    ]);
  });

  it("loads collections that reference each other, in one transaction", async () => {
    const collections = {
      teams: [{ id: 1, lead_id: 5 }],
      leads: [{ id: 5, team_id: 1 }],
    };
    const schema = await store(collections);
    expect(await database.documents(toJsonQuery(schema, "teams"))).toEqual(collections.teams);
    await expect(
      database.load(toInserts(schema, { teams: [{ id: 2, lead_id: 404 }] })),
    ).rejects.toThrow(/foreign key/i);
  });

  it("gives rows inserted by other clients a key", async () => {
    await store({ notes: [{ text: "first" }] });
    await database.run(["INSERT INTO notes (text) VALUES ('second')"]);
    expect(await database.rows("SELECT count(DISTINCT row_id)::int AS n FROM notes")).toEqual([{ n: 2 }]);
  });
});

describe("loading", () => {
  it("splits large loads into batches", async () => {
    const documents = Array.from({ length: 2345 }, (_, id) => ({ id, parts: [{ n: id }, { n: -id }] }));
    const schema = inferSchema({ rows: documents });
    const statements = toInserts(schema, { rows: documents }, { batchSize: 1000 });
    expect(statements.map((s) => (JSON.parse(s.values[0] as string) as unknown[]).length)).toEqual([
      1000, 1000, 345, 1000, 1000, 1000, 1000, 690,
    ]);
    expect(statements.every((s) => s.values.length === 1 && typeof s.values[0] === "string")).toBe(true);

    await database.run(toDDL(schema));
    await database.load(statements);
    expect(await database.rows("SELECT count(*)::int AS n FROM rows_parts")).toEqual([{ n: 4690 }]);
    expect(() => toInserts(schema, { rows: [] }, { batchSize: 0 })).toThrow(TypeError);
  });

  it("upserts: replaces documents that exist and rebuilds their nested rows", async () => {
    const first = {
      orders: [
        { id: 1, status: "open", items: [{ sku: "A", lots: [{ n: 1 }] }, { sku: "B", lots: [] }] },
        { id: 2, status: "open", items: [{ sku: "C", lots: [{ n: 2 }] }] },
      ],
    };
    const schema = await store(first);

    const second = {
      orders: [
        { id: 2, status: "shipped", items: [] },
        { id: 3, status: "open", items: [{ sku: "D", lots: [] }] },
        { id: 3, status: "hold", items: [{ sku: "E", lots: [{ n: 9 }] }] },
      ],
    };
    await database.load(toInserts(schema, second, { mode: "upsert" }));

    expect(await database.documents(toJsonQuery(schema, "orders"))).toEqual([
      first.orders[0],
      { id: 2, status: "shipped", items: [] },
      { id: 3, status: "hold", items: [{ sku: "E", lots: [{ n: 9 }] }] },
    ]);
    expect(await database.rows("SELECT count(*)::int AS n FROM orders_items_lots")).toEqual([{ n: 2 }]);

    // Loading the same thing again changes nothing.
    await database.load(toInserts(schema, second, { mode: "upsert" }));
    expect(await database.rows("SELECT count(*)::int AS n FROM orders_items")).toEqual([{ n: 3 }]);
  });

  it("upserts a collection whose only column is its key", async () => {
    const schema = await store({ tags: [{ id: "a" }] });
    await database.load(toInserts(schema, { tags: [{ id: "a" }, { id: "b" }] }, { mode: "upsert" }));
    expect(await database.rows("SELECT id FROM tags ORDER BY id")).toEqual([{ id: "a" }, { id: "b" }]);
  });

  it("names the value that does not fit, before anything is sent", () => {
    const schema = inferSchema({
      orders: [{ id: 1, total: 10, day: "2026-01-01", geo: { lat: 1.5 }, tags: ["a"], items: [{ qty: 1 }] }],
    });
    const base = { id: 2, total: 10, day: "2026-01-01", geo: { lat: 1.5 }, tags: ["a"], items: [{ qty: 1 }] };
    const failure = (document: unknown): string => {
      try {
        toInserts(schema, { orders: [base, document] });
      } catch (error) {
        expect(error).toBeInstanceOf(SchemaMismatchError);
        return (error as Error).message;
      }
      throw new Error("expected the load to be refused");
    };

    expect(failure({ ...base, total: "12.5" })).toBe('orders[1].total: expected integer, got a string ("12.5")');
    expect(failure({ ...base, total: 12.5 })).toBe("orders[1].total: expected integer, got a number (12.5)");
    expect(failure({ ...base, total: 3_000_000_000 })).toMatch(/expected integer, got a number/);
    expect(failure({ ...base, day: "2026-02-30" })).toMatch(/orders\[1\]\.day: expected date/);
    expect(failure({ ...base, total: null })).toBe(
      'orders[1].total: a value is required (column "total" is NOT NULL)',
    );
    expect(failure({ ...base, geo: undefined })).toMatch(/orders\[1\]\.geo\.lat: a value is required/);
    expect(failure({ ...base, geo: 5 })).toBe("orders[1].geo: expected an object, got a number (5)");
    expect(failure({ ...base, tags: "a" })).toMatch(/orders\[1\]\.tags: expected text\[\], got a string/);
    expect(failure({ ...base, tags: ["a", 2] })).toMatch(/orders\[1\]\.tags\[1\]: expected text, got a number/);
    expect(failure({ ...base, items: { qty: 1 } })).toMatch(/orders\[1\]\.items: expected an array of objects/);
    expect(failure({ ...base, items: [{ qty: 1 }, 7] })).toMatch(/orders\[1\]\.items\[1\]: expected an object/);
    expect(failure({ ...base, items: [{ qty: "x" }] })).toMatch(/orders\[1\]\.items\[0\]\.qty: expected integer/);
    expect(failure({ ...base, surprise: 1 })).toBe("orders[1].surprise: this field is not in the schema");
    expect(failure({ ...base, geo: { lat: 1, lng: 2 } })).toBe("orders[1].geo.lng: this field is not in the schema");
    expect(failure("not a document")).toMatch(/orders\[1\]: expected an object/);
  });

  it("can ignore fields the schema does not know", async () => {
    const schema = await store({ rows: [{ id: 1, kept: "a" }] });
    const statements = toInserts(schema, { rows: [{ id: 2, kept: "b", dropped: true }] }, { unknownFields: "ignore" });
    await database.load(statements);
    expect(await database.documents(toJsonQuery(schema, "rows"))).toEqual([
      { id: 1, kept: "a" },
      { id: 2, kept: "b" },
    ]);
  });

  it("refuses collections and schemas it cannot place", () => {
    const schema = inferSchema({ rows: [{ id: 1 }] });
    expect(() => toInserts(schema, { other: [{ id: 1 }] })).toThrow(SchemaError);
    expect(() => toInserts({ tables: [{ ...schema.tables[0]!, primaryKey: "nope" }] }, { rows: [] })).toThrow(SchemaError);
    const hostile = structuredClone(schema);
    hostile.tables[0]!.columns[0]!.type = "integer); DROP TABLE rows; --" as never;
    expect(() => toDDL(hostile)).toThrow(/Unsupported column type/);
    expect(() => toInserts(hostile, { rows: [{ id: 1 }] })).toThrow(/Unsupported column type/);
  });

  it("uses the id generator it is given", () => {
    const schema = inferSchema({ notes: [{ text: "a" }] });
    let n = 0;
    const [statement] = toInserts(schema, { notes: [{ text: "a" }, { text: "b" }] }, { generateId: () => `id-${(n += 1)}` });
    expect(JSON.parse(statement?.values[0] as string)).toEqual([
      { row_id: "id-1", text: "a" },
      { row_id: "id-2", text: "b" },
    ]);
  });
});

describe("evolution", () => {
  it("migrates a live database to hold documents of a new shape", async () => {
    const before = {
      orders: [
        { id: 1, total: 100, placed: "2026-01-05", contact: { email: "a@example.com" }, items: [{ sku: "A", qty: 2 }] },
        { id: 2, total: 250, placed: "2026-01-06", contact: { email: "b@example.com" }, items: [] },
      ],
    };
    const schema = await store(before);

    const after = {
      orders: [
        {
          id: 3,
          total: 99.95,
          placed: "sometime in March",
          contact: { email: "c@example.com", phone: "+1 555 0101" },
          discount: { code: "SPRING", percent: 10 },
          items: [{ sku: "B", qty: 1.5, serials: [{ code: "S-1" }, { code: "S-2" }] }],
          approvals: [{ by: "kim", at: "2026-03-01T10:00:00Z" }],
        },
        { id: 4, total: 5, placed: "2026-03-02", items: [] },
      ],
    };
    expect(() => toInserts(schema, after)).toThrow(SchemaMismatchError);

    const evolution = evolveSchema(schema, after);
    expect(evolution.conflicts).toEqual([]);
    expect(evolution.statements).toEqual([
      "ALTER TABLE orders ALTER COLUMN total TYPE numeric USING total::numeric",
      "ALTER TABLE orders ALTER COLUMN placed TYPE text USING placed::text",
      "ALTER TABLE orders ALTER COLUMN contact_email DROP NOT NULL",
      "ALTER TABLE orders ADD COLUMN contact_phone text",
      "ALTER TABLE orders_items ALTER COLUMN qty TYPE numeric USING qty::numeric",
      expect.stringContaining("CREATE TABLE orders_items_serials"),
      expect.stringContaining("CREATE INDEX orders_items_serials_orders_items_row_id_idx"),
      "ALTER TABLE orders ADD COLUMN discount_code text",
      "ALTER TABLE orders ADD COLUMN discount_percent integer",
      expect.stringContaining("CREATE TABLE orders_approvals"),
      expect.stringContaining("CREATE INDEX orders_approvals_orders_id_idx"),
    ]);

    await database.run(evolution.statements);
    await database.load(toInserts(evolution.schema, after));

    expect(await database.documents(toJsonQuery(evolution.schema, "orders"))).toEqual([
      {
        id: 1,
        total: 100,
        placed: "2026-01-05",
        contact: { email: "a@example.com", phone: null },
        discount: null,
        items: [{ sku: "A", qty: 2, serials: [] }],
        approvals: [],
      },
      {
        id: 2,
        total: 250,
        placed: "2026-01-06",
        contact: { email: "b@example.com", phone: null },
        discount: null,
        items: [],
        approvals: [],
      },
      {
        id: 3,
        total: 99.95,
        placed: "sometime in March",
        contact: { email: "c@example.com", phone: "+1 555 0101" },
        discount: { code: "SPRING", percent: 10 },
        items: [{ sku: "B", qty: 1.5, serials: [{ code: "S-1" }, { code: "S-2" }] }],
        approvals: [{ by: "kim", at: "2026-03-01T10:00:00+00:00" }],
      },
      { id: 4, total: 5, placed: "2026-03-02", contact: null, discount: null, items: [], approvals: [] },
    ]);

    // The evolved schema already holds both generations of documents: evolving again changes nothing.
    expect(evolveSchema(evolution.schema, before).statements).toEqual([]);
    expect(evolveSchema(evolution.schema, after).statements).toEqual([]);
  });

  it("converts existing values when a column has to become jsonb", async () => {
    const schema = await store({ rows: [{ id: 1, v: 5, tags: ["a"], when: "2026-01-01" }] });
    const next = { rows: [{ id: 2, v: "five", tags: [1, "b"], when: { year: 2026 } }] };
    const evolution = evolveSchema(schema, next);
    await database.run(evolution.statements);
    await database.load(toInserts(evolution.schema, next));
    expect(await database.documents(toJsonQuery(evolution.schema, "rows"))).toEqual([
      { id: 1, v: 5, tags: ["a"], when: "2026-01-01" },
      { id: 2, v: "five", tags: [1, "b"], when: { year: 2026 } },
    ]);
  });

  it("keeps timestamps readable when their column becomes text", async () => {
    const schema = await store({ rows: [{ id: 1, at: "2026-03-02T09:15:00Z", local: "2026-03-02T09:15:00", slots: ["2026-03-02T09:15:00Z"] }] });
    const next = { rows: [{ id: 2, at: "next week", local: "soon", slots: ["later"] }] };
    const evolution = evolveSchema(schema, next);
    expect(evolution.statements).toEqual([
      "ALTER TABLE rows ALTER COLUMN at TYPE text USING to_jsonb(at) #>> '{}'",
      "ALTER TABLE rows ALTER COLUMN local TYPE text USING to_jsonb(local) #>> '{}'",
      "ALTER TABLE rows ALTER COLUMN slots TYPE jsonb USING to_jsonb(slots)",
    ]);
    await database.run(evolution.statements);
    await database.load(toInserts(evolution.schema, next));
    expect(await database.documents(toJsonQuery(evolution.schema, "rows"))).toEqual([
      { id: 1, at: "2026-03-02T09:15:00+00:00", local: "2026-03-02T09:15:00", slots: ["2026-03-02T09:15:00+00:00"] },
      { id: 2, at: "next week", local: "soon", slots: ["later"] },
    ]);
  });

  it("widens a key and the columns that point at it together", async () => {
    const schema = await store({
      customers: [{ id: 1 }],
      orders: [{ id: 1, customer_id: 1, items: [{ sku: "A" }] }],
    });
    const next = {
      customers: [{ id: 5_000_000_000 }],
      orders: [{ id: 6_000_000_000, customer_id: 5_000_000_000, items: [{ sku: "B" }] }],
    };
    const evolution = evolveSchema(schema, next);
    expect(evolution.conflicts).toEqual([]);
    expect(evolution.statements).toEqual([
      "ALTER TABLE customers ALTER COLUMN id TYPE bigint USING id::bigint",
      "ALTER TABLE orders ALTER COLUMN customer_id TYPE bigint USING customer_id::bigint",
      "ALTER TABLE orders ALTER COLUMN id TYPE bigint USING id::bigint",
      "ALTER TABLE orders_items ALTER COLUMN orders_id TYPE bigint USING orders_id::bigint",
    ]);
    await database.run(evolution.statements);
    await database.load(toInserts(evolution.schema, next));
    expect(await database.rows("SELECT orders_id::text FROM orders_items ORDER BY orders_id")).toEqual([
      { orders_id: "1" },
      { orders_id: "6000000000" },
    ]);
  });

  it("adds a collection the schema has not held before", async () => {
    const schema = await store({ orders: [{ id: 1 }] });
    const next = { invoices: [{ id: 1, lines: [{ amount: 12.5 }] }] };
    const evolution = evolveSchema(schema, next);
    expect(evolution.schema.tables.map((t) => t.name)).toEqual(["orders", "invoices", "invoices_lines"]);
    await database.run(evolution.statements);
    await database.load(toInserts(evolution.schema, next));
    expect(await database.documents(toJsonQuery(evolution.schema, "invoices"))).toEqual(next.invoices);
  });
});

describe("guarded queries", () => {
  const readOnly = async (sql: string): Promise<unknown[]> => {
    const guarded = guardQuery(sql, { maxRows: 3 });
    return database.db.transaction(async (tx) => {
      await tx.exec("SET TRANSACTION READ ONLY");
      return (await tx.query(guarded)).rows;
    });
  };

  beforeEach(async () => {
    await store({ orders: [1, 2, 3, 4, 5].map((id) => ({ id, total: id * 10, note: "it's fine; really" })) });
  });

  it("runs a read query and caps its rows", async () => {
    expect(await readOnly("SELECT id FROM orders ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(await readOnly("select count(*)::int as n from orders where note = 'it''s fine; really'; ")).toEqual([
      { n: 5 },
    ]);
    expect(
      await readOnly("WITH big AS (SELECT * FROM orders WHERE total > 30) SELECT id FROM big ORDER BY id -- done"),
    ).toEqual([{ id: 4 }, { id: 5 }]);
    expect(await readOnly("(SELECT 1 AS n) UNION ALL (SELECT 2) ORDER BY n")).toEqual([{ n: 1 }, { n: 2 }]);
    expect(await readOnly("/* why */ VALUES (1), (2)")).toHaveLength(2);
  });

  it("is refused by PostgreSQL when a write is disguised as a query", async () => {
    await expect(readOnly("WITH gone AS (DELETE FROM orders RETURNING id) SELECT * FROM gone")).rejects.toThrow();
    await expect(readOnly("SELECT * INTO copy FROM orders")).rejects.toThrow();
    await database.run(["CREATE SEQUENCE ticket"]);
    await expect(readOnly("SELECT nextval('ticket')")).rejects.toThrow(/read-only/);
    await expect(readOnly("SELECT id FROM orders FOR UPDATE")).rejects.toThrow();
    expect(await database.rows("SELECT count(*)::int AS n FROM orders")).toEqual([{ n: 5 }]);
  });

  it("rejects anything that is not one read query", () => {
    for (const sql of [
      "",
      "   -- nothing here",
      "SELECT 1; SELECT 2",
      "SELECT 1; DROP TABLE orders",
      "DELETE FROM orders",
      "UPDATE orders SET total = 0",
      "INSERT INTO orders (id) VALUES (9)",
      "DROP TABLE orders",
      "/* SELECT */ TRUNCATE orders",
      "EXPLAIN ANALYZE DELETE FROM orders",
      "COMMIT",
      "SET search_path TO public",
      "CALL something()",
      "DO $$ BEGIN DELETE FROM orders; END $$",
      "SELECT 'unterminated",
      "SELECT 1 /* unterminated",
    ]) {
      expect(() => guardQuery(sql), sql).toThrow(QueryRejectedError);
    }
    expect(() => guardQuery("SELECT 1", { maxRows: 0 })).toThrow(TypeError);
  });
});
