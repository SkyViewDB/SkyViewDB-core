/**
 * JSON in, relational PostgreSQL out, JSON back again.
 *
 *   npm run example
 *
 * Runs against an embedded PostgreSQL (PGlite), so there is nothing to set up. With another driver only the
 * three lines that execute SQL change. In your own project, import from "@skyviewdb/core".
 */
import { PGlite } from "@electric-sql/pglite";
import {
  describeSchema,
  evolveSchema,
  guardQuery,
  inferSchema,
  toDDL,
  toInserts,
  toJsonQuery,
} from "../src/index.js";

const data = {
  customers: [
    { id: 1, name: "Northline Builders", tier: "gold" },
    { id: 2, name: "Ridgeway Mining", tier: "silver" },
  ],
  orders: [
    {
      id: 1001,
      customerId: 1,
      placedAt: "2026-03-02T09:15:00Z",
      shipping: { city: "Calgary", country: "CA" },
      tags: ["rush"],
      items: [
        { sku: "RB-16", qty: 120, unitPrice: 9.75 },
        { sku: "CM-40", qty: 12, unitPrice: 55.5 },
      ],
    },
    {
      id: 1002,
      customerId: 2,
      placedAt: "2026-03-03T16:40:00Z",
      shipping: { city: "Sudbury", country: "CA" },
      tags: [],
      items: [{ sku: "RB-16", qty: 40, unitPrice: 9.75 }],
    },
  ],
};

const heading = (title: string) => console.log(`\n-- ${title} ${"-".repeat(Math.max(0, 66 - title.length))}`);

const db = new PGlite();

// 1. Derive the schema and create it.
const schema = inferSchema(data);
const ddl = toDDL(schema);
heading("schema");
console.log(`${ddl.join(";\n\n")};`);
await db.exec(ddl.join(";\n"));

// 2. Load the documents. One JSON parameter per statement; PostgreSQL does the typing.
await db.transaction(async (tx) => {
  for (const statement of toInserts(schema, data)) await tx.query(statement.text, statement.values);
});

// 3. It is ordinary SQL now.
heading("revenue by customer");
const revenue = await db.query(`
  SELECT c.name, sum(i.qty * i.unit_price) AS revenue
  FROM customers c
  JOIN orders o ON o.customer_id = c.id
  JOIN orders_items i ON i.orders_id = o.id
  GROUP BY c.name
  ORDER BY revenue DESC`);
console.table(revenue.rows);

// 4. And it is still JSON when you want it to be.
heading("one order, as a document");
const documents = await db.query<{ document: unknown }>(toJsonQuery(schema, "orders", { where: "t.id = $1" }), [1001]);
console.log(JSON.stringify(documents.rows[0]?.document, null, 2));

// 5. The data changes shape. Ask for the migration instead of writing it.
const incoming = {
  orders: [
    {
      id: 1003,
      customerId: 1,
      placedAt: "2026-03-09T08:00:00Z",
      shipping: { city: "Calgary", country: "CA", instructions: "Gate 4" },
      tags: ["repeat"],
      discount: 0.05,
      items: [{ sku: "RB-16", qty: 62.5, unitPrice: 9.75 }],
    },
  ],
};
const evolution = evolveSchema(schema, incoming);
heading("migration for the new documents");
console.log(`${evolution.statements.join(";\n")};`);
await db.transaction(async (tx) => {
  for (const statement of evolution.statements) await tx.query(statement);
  for (const statement of toInserts(evolution.schema, incoming)) await tx.query(statement.text, statement.values);
});

// 6. Hand the schema to a language model, and run what it writes without risk to the data.
heading("schema description for a prompt");
console.log(describeSchema(evolution.schema));

const written = "SELECT sku, sum(qty) AS units FROM orders_items GROUP BY sku ORDER BY units DESC";
heading("a model's query, guarded");
const answer = await db.transaction(async (tx) => {
  await tx.exec("SET TRANSACTION READ ONLY");
  return tx.query(guardQuery(written, { maxRows: 100 }));
});
console.table(answer.rows);

await db.close();
