# The rehearsal Studio runs

A migration step is accepted by the `rehearsal@1` verifier. It runs the commands the brief's checks name, in this
order, in one disposable workspace with its services, and stops at the first command that exits non-zero:

| Phase | Check that names the command | What the command must do |
| --- | --- | --- |
| seed | `prepare` | Create the disposable database in its original shape and load the fixture records. |
| source | `sourceProbe` | Print the records as a JSON array of objects, normalized (stable keys, stable order). |
| forward | `probe` | Apply the forward migration. |
| target | `targetProbe` | Confirm the new shape is in place, then print the same normalized records. |
| recover | `recover` | Apply the recovery path. |
| recovered | `sourceProbe` again | Print the records again; the original shape must be back. |

The three printed outputs must be identical once normalized. If the brief pins an expected inventory, each output is
compared with it record by record instead.

Make the probes prove the shape as well as the data: the target probe should exit non-zero if the new column, table or
constraint is missing, and the source probe should exit non-zero if a migrated shape is still present. Then a migration
that silently did nothing, or a recovery that left the new shape behind, fails the rehearsal instead of passing it.

Normalize what the migration is allowed to change. If a column is renamed or split, print the record in one agreed form
in every phase, for example by reading through the old and new names in turn, so equal data compares equal.
