# 0008. Device attempt clock and interrupt deadlines

- Status: Accepted
- Date: 2026-12-01

## Context

ADR 0003 derives virtual time from instruction execution. Devices need a clock that
advances during exceptions and interrupts and is independent of guest writes to
`mcycle`. Timer interrupts need to fire at exact attempt boundaries inside a `run`
call. The hart and MMIO devices communicate through contracts in `core`.

## Decision

The hart starts the device clock at zero on reset. Its value is the exact number of
completed attempts, exposed as a `bigint` through the interrupt-source connection. A
retired instruction, a synchronous exception and interrupt entry each consume one
attempt. A guest write to `mcycle` has no effect on this clock.

Each connected source owns its contribution to each pending line and may set one
absolute, one-shot deadline, replace it or cancel it. The hart ORs the sources' lines
into `mip`. Reset clears the deadlines and line contributions and keeps connections
available for devices to reinitialize.

An attempt proceeds in this order:

1. At completed count `k`, visit due sources in connection order. Clear a due deadline
   before calling its source so the callback can schedule the next one. A source is
   visited at most once per attempt.
2. Check enabled pending lines after the callbacks. An interrupt asserted by a deadline
   at count `k` can be taken on that same attempt, before instruction fetch.
3. If no interrupt is taken, execute the instruction or enter its synchronous trap.
   Every MMIO access during this attempt sees `k`. A line change or a deadline written
   by MMIO during execution is first eligible at the next attempt boundary. A deadline
   at or before the count at that boundary is due.
4. Increment the count to `k + 1`.

A board chooses a positive integer ratio of attempts per virtual timer tick. With
ratio `r`, a device advances by `floor((k - anchorAttempt) / r)` ticks from its
anchor value and schedules a transition on the absolute attempt where the relevant
tick arrives. A device can establish a new anchor on a guest timer write. Device
registers define their own width and wrap behavior. This clock also gives the PLIC,
UART and Sstc a shared time base for events.

The hart combines the earliest deadline and interrupt eligibility into a numeric
threshold. The normal path compares the current offset with that threshold once per
attempt. A wide numeric offset is periodically folded into a `bigint` epoch so ordinary
increments and comparisons stay allocation-free while the clock remains exact.

## Consequences

Equal sequences of attempts reach the same device clock and deadline boundaries
across different `run` budgets or repeated `step` calls. Devices can update a deadline
during MMIO without a per-attempt tick callback.
