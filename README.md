# SkyViewDB Core

[![CI](https://github.com/SkyViewDB/SkyViewDB-core/actions/workflows/ci.yml/badge.svg)](https://github.com/SkyViewDB/SkyViewDB-core/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

SkyViewDB is an AI-native database technology that combines the flexibility of JSON with the power of SQL,
enabling intelligent schema creation, dynamic data organization, and seamless querying.

This package is its core. Give it JSON documents and it works out the tables, column types, keys and
relationships, creates them in PostgreSQL, loads the data, and writes the migration when the data changes
shape. What you get is an ordinary relational database, with joins, constraints and indexes, that can still
hand every row back as the document it came from.

- **Schema inference.** Types, nullability, primary keys, foreign keys and child tables, derived from the data.
- **Nothing is dropped.** Values without a stable shape are kept as `jsonb` instead of being forced or discarded.
- **Schema evolution.** New documents produce a migration that only ever widens: no data is lost or rewritten lossily.
- **JSON round trip.** One generated query reassembles rows into the original documents, nested arrays in order.
- **Built for language models.** A compact schema description for prompts, and a guard for the SQL that comes back.
- **Small.** TypeScript, no runtime dependencies, works with any PostgreSQL driver.

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [How JSON becomes tables](#how-json-becomes-tables)
- [Loading documents](#loading-documents)
- [Reading documents back](#reading-documents-back)
- [Evolving a schema](#evolving-a-schema)
- [Working with language models](#working-with-language-models)
- [API](#api)
- [Compatibility](#compatibility)
- [Development](#development)

## Install

```bash
npm install github:SkyViewDB/SkyViewDB-core
```

The package is ESM and ships its own type declarations. It needs Node.js 22 or later.

## Quick start

```ts
import { inferSchema, toDDL, toInserts, toJsonQuery } from "@skyviewdb/core";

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
  ],
};

const schema = inferSchema(data);

await client.query("BEGIN");
for (const statement of toDDL(schema)) await client.query(statement);
for (const statement of toInserts(schema, data)) await client.query(statement);
await client.query("COMMIT");
```

`toDDL(schema)` is the schema SkyViewDB derived:

```sql
CREATE TABLE customers (
  id integer PRIMARY KEY,
  name text NOT NULL,
  tier text NOT NULL
);

CREATE TABLE orders (
  id integer PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES customers (id),
  placed_at timestamptz NOT NULL,
  shipping_city text NOT NULL,
  shipping_country text NOT NULL,
  tags text[] NOT NULL
);

CREATE INDEX orders_customer_id_idx ON orders (customer_id);

CREATE TABLE orders_items (
  row_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  orders_id integer NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  position integer NOT NULL,
  sku text NOT NULL,
  qty integer NOT NULL,
  unit_price numeric NOT NULL
);

CREATE INDEX orders_items_orders_id_idx ON orders_items (orders_id, position);
```

From here it is plain SQL:

```sql
SELECT c.name, sum(i.qty * i.unit_price) AS revenue
FROM customers c
JOIN orders o ON o.customer_id = c.id
JOIN orders_items i ON i.orders_id = o.id
GROUP BY c.name;
```

And still JSON whenever that is the better shape:

```ts
const { rows } = await client.query(toJsonQuery(schema, "orders", { where: "t.id = $1" }), [1001]);
rows[0].document;
// { id: 1001, customerId: 1, placedAt: "2026-03-02T09:15:00+00:00",
//   shipping: { city: "Calgary", country: "CA" }, tags: ["rush"],
//   items: [{ sku: "RB-16", qty: 120, unitPrice: 9.75 }, { sku: "CM-40", qty: 12, unitPrice: 55.5 }] }
```

A complete, runnable version of this walkthrough is in [`examples/quickstart.ts`](examples/quickstart.ts). It uses
an embedded PostgreSQL, so `npm run example` works with nothing installed.

### Drivers

The functions return SQL; running it is left to the driver you already use. A statement from `toInserts` is
`{ text, values }` with a single text parameter.

```ts
// node-postgres
for (const statement of toInserts(schema, data)) await client.query(statement);

// Neon serverless
await sql.transaction(toInserts(schema, data).map((s) => sql.query(s.text, s.values)));

// PGlite
await db.transaction(async (tx) => {
  for (const s of toInserts(schema, data)) await tx.query(s.text, s.values);
});
```

Run a load, or a migration, in one transaction.

## How JSON becomes tables

Each collection becomes a table. Inside a document:

| In the JSON | In PostgreSQL |
| --- | --- |
| Whole number | `integer`, or `bigint` when a value needs 64 bits |
| Number with a fraction | `numeric` (exact), or `double precision` with `decimalType` |
| `true` / `false` | `boolean` |
| String | `text`; `uuid`, `date`, `timestamp` or `timestamptz` when every value is one |
| Nested object | Columns of the same table: `shipping.city` → `shipping_city` |
| Array of scalars | Array column: `text[]`, `integer[]`, … |
| Array of objects | Child table with a reference to its parent and a `position` column |
| Mixed types, deep nesting, objects whose keys are data | `jsonb` |
| `null`, or a key that is sometimes absent | The column is nullable; otherwise it is `NOT NULL` |

**Names.** Keys become `snake_case` identifiers (`unitPrice` → `unit_price`). Collisions get a numeric suffix,
long names are shortened without losing uniqueness, reserved words are quoted, and names PostgreSQL keeps for
itself (`xmin`, `ctid`, `pg_…`) are avoided. The original key is kept in the schema, so documents read back with
the keys they arrived with.

**Keys.** A field named `id`, `_id`, `uuid`, `guid` or `<collection>_id` becomes the primary key when it is
present and unique in every document. Otherwise a `row_id` is generated as a time-ordered UUID, which keeps rows
in the order the documents were given.

**Relationships.** A column such as `customerId`, `customer_id` or `customer.id` becomes a foreign key to the
`customers` collection when the types match and every value exists there. References that form a cycle are
created as deferred constraints so both sides can be loaded in one transaction.

**Strings stay strings.** `"02134"` is `text`, not a number: leading zeros and identifiers survive.

**Options.**

```ts
inferSchema(data, {
  flattenDepth: 2,            // levels of nested objects turned into columns; deeper ones are jsonb
  childTables: true,          // false keeps arrays of objects as jsonb
  detectFormats: true,        // false makes every string text
  detectReferences: true,     // false adds no foreign keys between collections
  decimalType: "numeric",     // or "double precision"
  json: ["orders.payload"],   // paths to keep as jsonb without looking inside
});
```

The result is plain data. Store it as JSON next to your migrations, review it, edit it by hand, and pass it back
to any function here.

## Loading documents

```ts
const statements = toInserts(schema, { orders: newOrders }, { mode: "upsert" });
```

- Every statement carries its rows as one JSON parameter that PostgreSQL unpacks and types itself. There is no
  parameter-count limit to work around and no driver-specific type handling.
- Large loads are split into batches (`batchSize`, default 1000 rows per statement), ordered so referenced rows
  are inserted first.
- `mode: "upsert"` replaces documents whose key already exists and rebuilds their nested rows, which makes a
  load safe to repeat. Collections with a generated key are always inserted.
- Documents are validated against the schema before any SQL is returned. A value that does not fit throws
  `SchemaMismatchError` with its exact location, rather than failing halfway through a transaction:

  ```
  orders[3].items[0].qty: expected integer, got a string ("12")
  ```

- A field the schema has no place for is an error by default, so nothing is dropped silently.
  `unknownFields: "ignore"` skips it instead.

## Reading documents back

`toJsonQuery(schema, collection, { where?, limit? })` returns one statement that produces a `document` column per
row. Nested objects and child tables are reassembled inside PostgreSQL, child rows in their original order.

Values come back exactly as they went in, with these representational differences:

- A field that was absent reads back as `null`; an absent array of objects reads back as `[]`.
- An optional nested object whose fields are all null reads back as `null`.
- Timestamps with a zone come back in the session time zone, formatted as ISO 8601
  (`2026-03-02T09:15:00+00:00`). Dates, timestamps and UUIDs use PostgreSQL's canonical spelling.
- Key order inside an object is not preserved.

`where` is inserted as written, against the alias `t`. Pass values as parameters.

## Evolving a schema

Data changes shape. `evolveSchema` compares new documents with the schema you have and returns the next schema
together with the migration that gets the database there:

```ts
const { schema: next, statements, conflicts } = evolveSchema(schema, { orders: incoming });
```

```sql
ALTER TABLE orders ADD COLUMN shipping_instructions text;
ALTER TABLE orders_items ALTER COLUMN qty TYPE numeric USING qty::numeric;
ALTER TABLE orders ADD COLUMN discount numeric;
```

Changes only ever widen, and existing rows are converted in place:

| New documents contain | Migration |
| --- | --- |
| A field the schema has not seen | `ADD COLUMN`, nullable |
| An array of objects it has not seen | `CREATE TABLE` for the child table |
| A collection it has not seen | `CREATE TABLE`, with its child tables |
| A value wider than the column | `integer` → `bigint` → `numeric`; `date`, `uuid`, timestamps → `text` |
| A value of another kind altogether | The column becomes `jsonb`; existing values are converted with `to_jsonb` |
| `null`, or no value, for a required column | `DROP NOT NULL` |

A change that would need a decision is not guessed at. It is reported in `conflicts` and that part of the schema
is left alone: a key that changes type or goes missing, a nested object that turns into a scalar, an array of
objects that starts holding something else. Documents that hit a conflict are refused by `toInserts` with a
`SchemaMismatchError` until the schema is adjusted.

`evolveSchema` never modifies the schema it is given, and it returns no statements when the documents already
fit. Pass the same options you passed to `inferSchema`.

## Working with language models

A model writes good SQL when it knows the real schema. `describeSchema` states it in a few lines per table,
including the relationships to join on and the JSON field behind each column:

```ts
const prompt = `Answer with one PostgreSQL query.\n\n${describeSchema(schema)}\n\nQuestion: ${question}`;
```

```text
orders: one row per document in "orders"
  id integer (primary key)
  customer_id integer (references customers.id; JSON "customerId")
  placed_at timestamptz (JSON "placedAt")
  shipping_city text (JSON "shipping.city")
  shipping_country text (JSON "shipping.country")
  tags text[]

orders_items: one row per element of "items" in orders
  row_id uuid (primary key, generated)
  orders_id integer (references orders.id)
  position integer (index in the parent array, from 0)
  sku text
  qty integer
  unit_price numeric (JSON "unitPrice")
```

`guardQuery` prepares the SQL that comes back. It accepts exactly one read query and returns it wrapped as a
subquery with a row limit, a position where PostgreSQL itself rejects anything that writes:

```ts
const sql = guardQuery(modelOutput, { maxRows: 200 });

await client.query("BEGIN TRANSACTION READ ONLY");
await client.query("SET LOCAL statement_timeout = '5s'");
const { rows } = await client.query(sql);
await client.query("ROLLBACK");
```

`guardQuery` is a first line of defence, not a sandbox. Keep the two guarantees only the database can give: run
the query in a read-only transaction as above, and connect with a role that has `SELECT` on the tables it may
read and nothing else.

## API

| Function | Returns |
| --- | --- |
| `inferSchema(collections, options?)` | The `Schema` for a set of named document collections |
| `toDDL(schema)` | `string[]`: `CREATE TABLE` and `CREATE INDEX` statements, in dependency order |
| `toInserts(schema, collections, options?)` | `Statement[]`: parameterised statements that load the documents |
| `toJsonQuery(schema, collection, options?)` | `string`: a query returning each row as its original document |
| `evolveSchema(schema, collections, options?)` | `{ schema, statements, conflicts }` for documents of a new shape |
| `describeSchema(schema)` | `string`: the schema in a compact form for prompts |
| `guardQuery(sql, options?)` | `string`: one read query, wrapped with a row limit; throws `QueryRejectedError` |
| `splitSqlStatements(script)` | `string[]`: the statements of a SQL script, aware of strings, comments and dollar quotes |
| `toIdentifier`, `quoteIdentifier`, `quoteLiteral`, `uuidv7` | The naming, quoting and key helpers used internally |

Errors are typed: `SchemaError` for an inconsistent schema, `SchemaMismatchError` for a document that does not
fit (with a `location`), `QueryRejectedError` from `guardQuery`, `SqlSyntaxError` from `splitSqlStatements`.
All types are exported; every function is documented inline.

## Compatibility

- **PostgreSQL.** The generated SQL uses `jsonb` functions and `gen_random_uuid()`, available without extensions
  since PostgreSQL 13. The test suite runs on PostgreSQL 19 (embedded through [PGlite](https://pglite.dev)).
- **Drivers.** Any driver that can send a statement with a text parameter. The suite runs on PGlite; the same
  statements have been verified with node-postgres.
- **Runtime.** Node.js 22 or later. The library itself uses only standard JavaScript and Web Crypto.

## Development

```bash
npm install
npm test            # unit tests, plus round trips against an embedded PostgreSQL
npm run typecheck
npm run example
```

The suite includes a property test that invents collections, stores them, lets their shape drift, evolves the
schema and checks that every document comes back. Run a longer sweep with `PROPERTY_ROUNDS=5000 npm test`.

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, see
[SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE)
