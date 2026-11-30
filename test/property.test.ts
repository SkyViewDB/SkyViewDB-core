/**
 * Property test: whatever the documents look like, they can be stored, and they come back.
 *
 * Each round invents a collection, stores a first batch, then evolves the schema for a second batch whose
 * shape has drifted. The generator is seeded, so a failure can be replayed from the round it reports.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evolveSchema, inferSchema, SchemaMismatchError, toDDL, toInserts, toJsonQuery } from "../src/index.js";
import { TestDatabase } from "./helpers.js";

/** Run a longer sweep with `PROPERTY_ROUNDS=5000 npm test`; replay other inputs with `PROPERTY_SEED`. */
const ROUNDS = Number(process.env.PROPERTY_ROUNDS ?? 150);
const SEED = Number(process.env.PROPERTY_SEED ?? 0x5eed);

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Random {
  constructor(private readonly next: () => number) {}
  chance(p: number): boolean {
    return this.next() < p;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)] as T;
  }
}

const KEYS = [
  "name", "Name", "total", "unitPrice", "unit_price", "select", "order", "position", "row_id", "values", "a b",
  "x.y", "é", "🚧", "", "7up", "data", "type", "kind", "note's", 'say "hi"', "back\\slash", "tags", "meta", "items",
  "lines", "geo", "when", "at", "UPPER", "camelCaseKey", "json", "table", "t", "r", "k",
] as const;

const WORDS = ["", "a", "Ada", "it's", 'say "hi"', "semi;colon", "back\\slash", "ünïcode ✓", "🚧 site", "NULL", "null", "00123", "{}", "[1,2]", "  pad  ", "line\nbreak", "tab\there", "$1", "%s"];

const KINDS = ["int", "big", "float", "bool", "str", "date", "ts", "uuid", "obj", "objs", "ints", "strs", "wild"] as const;
type Kind = (typeof KINDS)[number];

interface Template {
  kind: Kind;
  fields?: Map<string, Template>;
}

function template(random: Random, depth: number): Template {
  let kind = random.pick(KINDS);
  if (depth >= 3 && (kind === "obj" || kind === "objs")) kind = "str";
  if (kind !== "obj" && kind !== "objs") return { kind };
  return { kind, fields: fields(random, depth + 1, random.int(0, 4)) };
}

function fields(random: Random, depth: number, count: number): Map<string, Template> {
  const result = new Map<string, Template>();
  for (let i = 0; i < count; i += 1) result.set(random.pick(KEYS), template(random, depth));
  return result;
}

/** The same template with some fields retyped and some added: the drift a real feed shows over time. */
function drift(random: Random, original: Map<string, Template>, depth: number): Map<string, Template> {
  const result = new Map<string, Template>();
  for (const [key, node] of original) {
    if (random.chance(0.2)) result.set(key, template(random, depth));
    else if (node.fields) result.set(key, { kind: node.kind, fields: drift(random, node.fields, depth + 1) });
    else result.set(key, node);
  }
  for (let i = random.int(0, 2); i > 0; i -= 1) {
    const key = random.pick(KEYS);
    if (!result.has(key)) result.set(key, template(random, depth));
  }
  return result;
}

function hex(random: Random, length: number): string {
  let text = "";
  for (let i = 0; i < length; i += 1) text += random.int(0, 15).toString(16);
  return text;
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, "0");
}

function date(random: Random): string {
  return `${random.int(1990, 2040)}-${pad(random.int(1, 12))}-${pad(random.int(1, 28))}`;
}

function wild(random: Random, depth: number): unknown {
  const roll = random.int(0, depth >= 2 ? 5 : 8);
  if (roll === 0) return null;
  if (roll === 1) return random.int(-5, 5);
  if (roll === 2) return random.int(-1000, 1000) / 8;
  if (roll === 3) return random.chance(0.5);
  if (roll <= 5) return random.pick(WORDS);
  if (roll === 6) return Array.from({ length: random.int(0, 3) }, () => wild(random, depth + 1));
  const object: Record<string, unknown> = {};
  for (let i = random.int(0, 3); i > 0; i -= 1) object[random.pick(KEYS)] = wild(random, depth + 1);
  return object;
}

function value(random: Random, node: Template): unknown {
  switch (node.kind) {
    case "int":
      return random.int(-2000, 2000);
    case "big":
      return random.int(-9_000_000_000, 9_000_000_000);
    case "float":
      return random.chance(0.3) ? random.int(-50, 50) : random.int(-1_000_000, 1_000_000) / 1000;
    case "bool":
      return random.chance(0.5);
    case "str":
      return random.pick(WORDS);
    case "date":
      return date(random);
    case "ts": {
      const fraction = random.chance(0.4) ? `.${pad(random.int(0, 999), 3)}` : "";
      const zone = random.pick(["Z", "+00:00", "+05:30", "-08:00", "+0200"]);
      return `${date(random)}T${pad(random.int(0, 23))}:${pad(random.int(0, 59))}:${pad(random.int(0, 59))}${fraction}${zone}`;
    }
    case "uuid":
      return `${hex(random, 8)}-${hex(random, 4)}-4${hex(random, 3)}-8${hex(random, 3)}-${hex(random, 12)}`;
    case "obj":
      return document(random, node.fields ?? new Map());
    case "objs":
      return Array.from({ length: random.int(0, 3) }, () => document(random, node.fields ?? new Map()));
    case "ints":
      return Array.from({ length: random.int(0, 4) }, () => (random.chance(0.1) ? null : random.int(-9, 9)));
    case "strs":
      return Array.from({ length: random.int(0, 4) }, () => random.pick(WORDS));
    case "wild":
      return wild(random, 0);
  }
}

function document(random: Random, shape: Map<string, Template>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, node] of shape) {
    if (random.chance(0.15)) continue;
    result[key] = random.chance(0.1) ? null : value(random, node);
  }
  return result;
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * Removes the differences the README documents: an absent field reads back as null, an absent array of
 * objects as an empty array, an object with nothing in it as null, and an instant in the session time zone.
 */
function comparable(input: unknown): unknown {
  if (typeof input === "string") {
    return INSTANT.test(input) ? { instant: Date.parse(input.replace(/([+-]\d{2})(\d{2})$/, "$1:$2")) } : input;
  }
  if (Array.isArray(input)) {
    return input.map((item) => comparable(item) ?? null);
  }
  if (typeof input === "object" && input !== null) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) {
      const cleaned = comparable((input as Record<string, unknown>)[key]);
      if (cleaned === undefined || (Array.isArray(cleaned) && cleaned.length === 0)) continue;
      result[key] = cleaned;
    }
    return Object.keys(result).length === 0 ? undefined : result;
  }
  return input === null ? undefined : input;
}

let database: TestDatabase;

beforeAll(async () => {
  database = await TestDatabase.start();
});
afterAll(async () => {
  await database.stop();
});

describe("any documents", () => {
  it(`are stored, evolved and returned (${ROUNDS} seeded rounds)`, { timeout: 60_000 + ROUNDS * 200 }, async () => {
    let migrated = 0;
    let refused = 0;

    for (let round = 0; round < ROUNDS; round += 1) {
      const random = new Random(mulberry32(SEED + round));
      const shape = fields(random, 0, random.int(1, 7));
      const first = Array.from({ length: random.int(1, 6) }, (_, i) => ({ ...document(random, shape), id: i + 1 }));
      const drifted = drift(random, shape, 0);
      const second = Array.from({ length: random.int(1, 6) }, (_, i) => ({ ...document(random, drifted), id: 100 + i }));

      try {
        await database.reset();
        const schema = inferSchema({ things: first });
        await database.run(toDDL(schema));
        await database.load(toInserts(schema, { things: first }));
        expect(comparable(await database.documents(toJsonQuery(schema, "things")))).toEqual(comparable(first));

        const evolution = evolveSchema(schema, { things: second });
        await database.run(evolution.statements);
        // Whatever the migration did, the documents already stored are still there, unchanged.
        expect(comparable(await database.documents(toJsonQuery(evolution.schema, "things")))).toEqual(comparable(first));

        if (evolution.conflicts.length > 0) {
          // A reported conflict means the load is refused up front, never left to fail inside PostgreSQL.
          expect(() => toInserts(evolution.schema, { things: second })).toThrow(SchemaMismatchError);
          refused += 1;
          continue;
        }
        await database.load(toInserts(evolution.schema, { things: second }));
        expect(comparable(await database.documents(toJsonQuery(evolution.schema, "things")))).toEqual(
          comparable([...first, ...second]),
        );
        // The evolved schema is a fixed point for the documents it was evolved for.
        expect(evolveSchema(evolution.schema, { things: [...first, ...second] }).statements).toEqual([]);
        migrated += 1;
      } catch (error) {
        throw new Error(`round ${round} failed: ${(error as Error).message}`, { cause: error });
      }
    }

    // The generator has to exercise both outcomes for the test to mean anything.
    expect(migrated).toBeGreaterThan(ROUNDS / 3);
    expect(refused).toBeGreaterThan(0);
  });
});
