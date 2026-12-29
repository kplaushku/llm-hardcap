# 1. Reserve the cost in one statement

## Context

The cost of a call is known when it ends. A gateway that reads the balance before the call and adds the cost after it
lets every request in flight pass the same check. The money has to be set aside before the call, and that fact has to
survive the gateway.

## Decision

`ledger.hold()` is one SQL statement. It adds the amount to the tenant's `held_micros` if spent, held and the new amount
fit under the limit, and inserts a row in `holds` for the call. `ledger.settle()` closes that row and moves the money
from held to spent, again in one statement. It only closes a row that is open, so a second settlement changes nothing.

Two requests of the same tenant meet on the row lock. Postgres then evaluates the condition again on the row that the
first one left, at its default isolation level. There is no retry loop, and no transaction spans the call to a provider.

## Consequences

Every request waits for two commits. All holds of one tenant queue on one row. On the machine in the README that limited
one tenant to 1,816 calls per second in one run and to 558 in another, against 3,574 and 1,262 for fifty tenants. The
`holds` table grows by a row per call and nothing prunes it, because it is also the record of what was charged and why.

Postgres has to keep `synchronous_commit` on. With it off, a database crash can forget holds whose calls were made. A
failover to an asynchronous replica can do the same.

## Alternatives considered

- Counters in Redis with a time to live, as in LiteLLM. They are faster. But a hold is then an increment without a record
  of its own, and when the counter expires after a crash the money comes back, although the provider may have billed the
  call.
- `SELECT ... FOR UPDATE`, then an `UPDATE` and an `INSERT` in the same transaction. The result is the same, and the row
  stays locked for several round trips.
- Splitting a tenant's balance over several rows. It raises the ceiling, and then a request can be refused although
  another row has the money.
