---
name: database-migration
description: Schema and data migration procedure for Dev Studio tasks that change a database that already holds data. Orders the change so existing readers and writers keep working, writes a forward migration and a recovery path, and proves both by rehearsal on disposable data, where the records before, after and after recovery must reconcile. Use when a task brief names database.migration, or asks to migrate, rename, split, merge or backfill tables or columns. Not for designing a new data model from scratch (use database.schema.design).
---
# Database migration

Change a live schema without losing or corrupting data, and prove it before anyone runs it for real. The finished change
is a forward migration, a recovery path, and the probes that show the records survive both. Studio's rehearsal runs
them in order on disposable data and accepts the change only if the records reconcile at every step.

## Ground rules

- **Stay in scope.** Change only files inside the brief's writable scope.
- **Disposable data only.** Rehearse against the fixture or seed database the brief names. Never point a migration at a
  shared or production database.
- **Use the repository's migration tool and naming.** Add a new migration; never edit one that may already have run.
- **Every forward step has a way back.** Write the recovery (down migration, restore, or reverse transform) together
  with the forward step, and make it restore the original records exactly.
- **Leave this skill alone.** Its directory is staged by Studio, read-only, and not part of your change.

## Procedure

1. **Map source to target.** List each table and column that changes, what it becomes, and how every existing row maps
   across. Name the invariants that must hold before and after: row counts, keys, uniqueness, totals, foreign keys.
2. **Find every reader and writer.** Search the code for the affected tables and columns. If old code may still run
   while the migration is applied, plan an expand-then-contract sequence: add the new shape, write to both, move reads,
   and only then remove the old shape in a later step.
3. **Order for safety.** Add before you remove. Create new columns nullable or with a default, backfill, then add the
   constraint. Build large indexes in a way the engine allows without blocking writes where that matters. Keep each
   step small enough to reason about locks and running time.
4. **Write the forward migration** in the repository's tool. Make it fail loudly, not partially: one transaction where
   the engine allows it, and a check at the end that the invariants hold.
5. **Write the recovery path** that returns the schema and the records to their original state. Test it as seriously as
   the forward path.
6. **Fill the rehearsal.** The brief's checks name the commands Studio runs in order; make each one work against the
   disposable data. See `references/rehearsal.md` for what each phase must print.
7. **Rehearse locally** if you can: seed, probe the source, migrate, probe the target, recover, probe again. The three
   probe outputs must describe the same normalized records.
8. **Check and hand off.** Then reply with: the source-to-target mapping, the invariants, the step order and why, how
   recovery works, and any reader or writer that still needs a follow-up change.

## Acceptance

- [ ] The forward migration applies on the seeded disposable database and the target probe confirms the new shape.
- [ ] Recovery restores the original shape, and the source, target and recovered records reconcile.
- [ ] Every existing reader and writer is either compatible with each step or named for a follow-up.
- [ ] No migration that may already have run was edited.
- [ ] Every change is inside the writable scope.
