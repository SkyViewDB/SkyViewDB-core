# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-11-30

### Added

- `inferSchema`: tables, column types, nullability, primary keys, foreign keys and child tables derived from
  JSON documents.
- `toDDL`: the schema as `CREATE TABLE` and `CREATE INDEX` statements in dependency order.
- `toInserts`: validated, batched, parameterised loading, with an upsert mode.
- `toJsonQuery`: a single query that returns rows as the documents they were loaded from.
- `evolveSchema`: widening-only migrations for documents of a new shape, with conflicts reported separately.
- `describeSchema`: a compact schema description for language-model prompts.
- `guardQuery`: accepts a single read query and wraps it with a row limit.
- `splitSqlStatements`: a tokenizer-based splitter for PostgreSQL scripts.

[0.1.0]: https://github.com/SkyViewDB/SkyViewDB-core/releases/tag/v0.1.0
