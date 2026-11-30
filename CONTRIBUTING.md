# Contributing

Thanks for taking the time to improve SkyViewDB Core. Bug reports, test cases and pull requests are all welcome.

## Getting started

```bash
git clone https://github.com/SkyViewDB/SkyViewDB-core.git
cd SkyViewDB-core
npm install
npm test
```

You need Node.js 22 or later. Nothing else: the tests run against an embedded PostgreSQL.

| Command | What it does |
| --- | --- |
| `npm test` | Runs the whole suite |
| `npm run typecheck` | Type-checks sources, tests and examples |
| `npm run build` | Compiles `src/` to `dist/` |
| `npm run example` | Runs `examples/quickstart.ts` |

## Reporting a bug

The most useful report is a document that goes wrong. Please include:

- the JSON you passed in (trimmed to the smallest input that still shows the problem),
- what you got, and what you expected,
- your PostgreSQL version and driver.

For anything security-related, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Making a change

1. Open an issue first for anything larger than a fix, so the approach can be agreed before you write it.
2. Add a test that fails without your change. Behaviour that touches SQL belongs in `test/database.test.ts`,
   where it runs against a real database: generated SQL is only correct if PostgreSQL accepts it.
3. Run `npm test` and `npm run typecheck`.
4. Update `README.md` when behaviour or options change, and add a line to `CHANGELOG.md`.

If the property test fails, it reports the round, and the same round fails again on the next run: the generator
is seeded. Add the smallest input that reproduces the problem as a regular test.

## Design rules

These are the constraints every change is held to.

- **No value is dropped.** Data without a stable shape goes to `jsonb`; it is never coerced or discarded.
- **Evolution only widens.** A migration must leave every existing row readable. A change that cannot be made
  safely is reported as a conflict rather than guessed at.
- **Fail before the database does.** Problems in the input are reported with the location of the offending
  value, before any SQL is returned.
- **Nothing written into SQL is trusted.** Identifiers and literals are quoted, types are checked against a
  fixed list, and document values only ever travel as parameters.
- **No runtime dependencies**, and no dependence on a particular driver.
- **Deterministic output.** The same documents give the same schema, whatever order they arrive in.

## Style

- TypeScript in strict mode; no `any`.
- Comments explain why, not what. Public functions carry a doc comment with an example where it helps.
- Keep the public API small. New exports need a reason that a user would recognise.

## Licence

By contributing you agree that your contribution is licensed under the [Apache License 2.0](LICENSE).
