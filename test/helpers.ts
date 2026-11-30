import { PGlite } from "@electric-sql/pglite";
import type { Statement } from "../src/index.js";

/** A real PostgreSQL, embedded. One per test file; each test works in a schema of its own. */
export class TestDatabase {
  private constructor(readonly db: PGlite) {}

  static async start(): Promise<TestDatabase> {
    const db = new PGlite();
    await db.exec("SET TIME ZONE 'UTC'");
    return new TestDatabase(db);
  }

  /** Gives the next test an empty schema. */
  async reset(): Promise<void> {
    await this.db.exec("DROP SCHEMA IF EXISTS work CASCADE; CREATE SCHEMA work; SET search_path TO work");
  }

  /** Runs DDL or a migration in one transaction. */
  async run(statements: readonly string[]): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const statement of statements) await tx.query(statement);
    });
  }

  /** Runs parameterised statements in one transaction. */
  async load(statements: readonly Statement[]): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const statement of statements) await tx.query(statement.text, statement.values);
    });
  }

  async documents(query: string, values: unknown[] = []): Promise<unknown[]> {
    const result = await this.db.query<{ document: unknown }>(query, values);
    return result.rows.map((row) => row.document);
  }

  async rows<T = Record<string, unknown>>(query: string, values: unknown[] = []): Promise<T[]> {
    return (await this.db.query<T>(query, values)).rows;
  }

  async stop(): Promise<void> {
    await this.db.close();
  }
}
