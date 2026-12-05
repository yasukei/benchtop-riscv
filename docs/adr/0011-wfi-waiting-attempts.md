# 0011. WFI waiting attempts and deadline skips

- Status: Accepted
- Date: 2026-12-05
- Extends: [0008](0008-device-attempt-clock-and-interrupt-deadlines.md)

## Context

Linux idles with `wfi`. If the hart treats it as a no-op, idle code keeps executing
and virtual time advances one attempt at a time. Device deadlines already identify
the attempt boundaries when timer interrupt lines can change.

## Decision

A legal `wfi` retires and advances the PC. If `mie & mip` is zero, the hart then
waits. Local interrupt enables determine when to wake, independently of the global
enable bits and delegation.

Keep the boundary ordering from ADR 0008. First visit due device sources in
connection order and refresh their pending lines. Then wake a waiting hart if
`mie & mip` is nonzero. On wake, use the normal privilege, delegation and global
enable rules to decide whether to take an interrupt or fetch at the PC after `wfi`.

This adds a waiting attempt to the attempt kinds in ADR 0008. If the hart still
waits after checking the lines, the attempt advances the device clock and `mcycle`
without fetching or retiring an instruction. The board derives `time` from that
same clock. `step()` consumes one attempt, and reset clears the wait.

`run(budget)` can advance across consecutive waiting attempts in bulk. It stops
the skip at the earliest scheduled device deadline or at the end of the remaining
budget, whichever comes first. The skipped range excludes the deadline boundary,
which is processed on the next attempt if there is budget left. Without a scheduled
deadline it can skip to the end of the budget. An enabled line asserted between
calls is checked on the next attempt before any skip.

The read-only `Hart.waiting` getter reports the current waiting state.
`Hart.nextDeadline` returns the exact absolute attempt count as a `bigint` for the
earliest pending device deadline, or `undefined` when none is scheduled. The getter
reports device deadlines independently of the hart's waiting state and the passive
PC sampler in [ADR 0010](0010-machine-observation.md).

## Consequences

Equal budgets produce the same state with `run` and repeated `step` calls,
including at a device deadline. A long wait can advance the emulated clock with
work proportional to the number of deadline and clock epoch boundaries. The Worker
can use the getters to decide when to run the next slice under [#104].

[#104]: https://github.com/yasukei/benchtop-riscv/issues/104
