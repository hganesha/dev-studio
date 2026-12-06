---
name: database-schema-design
description: Relational schema design procedure for Dev Studio tasks that add or change tables, keys, constraints or indexes. Models the entities, cardinality, tenant boundaries and expected query paths, writes the schema in the repository's own migration or DDL format, and backs it with executable invariant checks and representative queries that run in the brief's verification command. Use when a task brief names database.schema.design, or asks for a new data model, a table, a constraint or an index. Not for moving existing data between schemas (use database.migration) and not for query tuning alone.
---
# Database schema design

Design a schema a reviewer can trust from evidence: every rule the data must obey is written down as a constraint where
the engine can enforce it, and as an executable check where it cannot. The finished change is schema files and checks in
the repository; the checks passing on fresh and existing data is how the design is accepted.

## Ground rules

- **Stay in scope.** Change only files inside the brief's writable scope.
- **Use the repository's format.** Write DDL the way the project already does (plain SQL migrations, an ORM schema, a
  migration framework). Do not introduce a new migration tool unless the brief allows it.
- **Target the engine the project runs.** PostgreSQL unless the repository shows another engine. Do not rely on features
  the pinned engine version lacks.
- **Never touch real data.** Work against the disposable database the environment provides, or against fixtures.
- **Leave this skill alone.** Its directory is staged by Studio, read-only, and not part of your change.

## Procedure

1. **Read what exists.** Find the current schema source, migrations, seed or fixture data, and the code that reads and
   writes the affected tables. Note naming conventions, key types, timestamp handling and how tenants are separated.
2. **Model before writing DDL.** List each entity with its identity, attributes and lifecycle. For each relationship
   state the cardinality (one-to-one, one-to-many, many-to-many) and what happens on delete. Name the tenant or owner
   boundary every row belongs to.
3. **Write down the invariants.** One line each, for example "an order belongs to exactly one customer of the same
   tenant", "email is unique per tenant, case-insensitive", "amount is never negative". Mark each as enforced by the
   engine (key, foreign key, unique, check, not null, exclusion) or by an executable check.
4. **List the query paths.** The reads and writes the change must serve, with their filters and sort order. Each common
   filter or join needs an index or a stated reason why not; each index needs a query that uses it.
5. **Write the schema.** Primary keys on every table, foreign keys with explicit delete behaviour, `NOT NULL` by default,
   check constraints for value rules, and unique constraints that include the tenant column where uniqueness is per
   tenant. Prefer additive changes; a destructive change belongs in a database.migration step with a rehearsal.
6. **Make the invariants executable.** Add checks that run in the brief's verification command: each inserts a row that
   breaks one invariant and expects the engine (or the check) to refuse it, and each representative query runs against
   seeded data and returns the expected rows. See `references/invariant-checks.md` for the shape.
7. **Check existing data.** If tables already hold rows, add a check that the current fixture or seed data satisfies the
   new constraints, so the change cannot fail on data that is already there.
8. **Check and hand off.** Run the verification command. Then reply with: the entity list, the invariants and how each is
   enforced, the query paths and their indexes, and anything you left out with the reason.

## Acceptance

- [ ] Every invariant is enforced by a constraint or by an executable check that the verification command runs.
- [ ] The checks pass on a fresh database and on the existing fixture or seed data.
- [ ] Every index serves a listed query path; every listed query path is served or explained.
- [ ] Tenant or owner boundaries are part of the keys and uniqueness rules where they apply.
- [ ] The verification command passes and every change is inside the writable scope.
