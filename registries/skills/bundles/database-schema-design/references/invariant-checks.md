# Invariant checks: shape

Each invariant becomes one small check the verification command runs. Keep them in the project's test framework, next
to the schema they protect. The pattern is the same in any language:

1. Start from a known state: an empty disposable database with the schema applied, plus the minimum rows the check needs.
2. Do the one thing the invariant forbids.
3. Expect the refusal: a constraint violation from the engine, or a failed assertion from the check.
4. Leave nothing behind: roll back the transaction or drop the disposable database.

Examples, written as the rule and the action that must be refused:

| Invariant | Action the check performs | Expected result |
| --- | --- | --- |
| An order belongs to a customer of the same tenant | Insert an order whose customer is in another tenant | Foreign key or check violation |
| Email is unique per tenant, ignoring case | Insert `A@x.test` and `a@x.test` for one tenant | Unique violation on the second insert |
| The same email may exist in two tenants | Insert `a@x.test` in tenant 1 and tenant 2 | Both inserts succeed |
| Amount is never negative | Insert an amount of -1 | Check violation |
| Deleting a customer with orders is refused | Delete a customer that has an order | Foreign key violation (or the documented cascade) |

Representative queries are checks too: seed a few rows, run the query a listed path needs, and compare the exact rows
returned. When the engine can show a plan, it is worth asserting that a listed index is used for the filter it serves,
but only on data large enough for the planner to choose it.
