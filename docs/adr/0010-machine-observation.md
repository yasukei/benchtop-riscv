# 0010. Machine observation

- Status: Accepted
- Date: 2026-12-05
- Extends: [0003](0003-virtual-time.md), [0004](0004-machine-in-a-web-worker.md), [0008](0008-device-attempt-clock-and-interrupt-deadlines.md)

## Context

The M4 inspector follows activity from the hart and devices through OpenSBI, Linux and
user processes. The views need a common record of what happened, including during boot
and while a view was hidden. Observation must preserve the guest's execution and the
Worker's idle scheduling.

## Decision

### Producers and event kinds

Define an optional observation sink in `core` with a typed callback for each event kind.
The boards wire the sink to the hart and devices. Disabled kinds have no active callback.
Each producer checks its callback at the event site before reading observation fields
or calling the sink. Callbacks run synchronously, take scalar fields and write directly to
preallocated storage. Only the sink can decide which records to retain. It cannot stop,
retry or change a guest operation. Recorder or capture errors are handled on the
observation side of the boundary and cannot propagate into execution.

| Kind                  | Emission point and payload                                                                                                                                                                                                                                                 | Default |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Trap entry            | After the hart commits trap entry and before any handler instruction. Record exception or interrupt, cause without the interrupt bit, `tval`, `epc`, previous and new privilege, and entry `satp` and `sscratch`. For an `ecall`, also record `a0`–`a7` as raw RV32 words. | On      |
| Trap return           | When `mret` or `sret` successfully commits. Record the operation, previous and new privilege, new `pc`, `satp`, `sscratch`, and `a0` and `a1` as raw RV32 words.                                                                                                           | On      |
| `satp` write          | When any CSR instruction writes `satp`. Record the current privilege and the old and committed values, including writes that leave the value unchanged.                                                                                                                    | On      |
| WFI wait              | When a retiring `wfi` actually enters the waiting state. Record the current privilege and the PC of the instruction after `wfi`.                                                                                                                                           | On      |
| WFI wake              | At the boundary where a waiting hart resumes, before interrupt entry or the next instruction. Record the current privilege and resumed PC.                                                                                                                                 | On      |
| MMIO access           | For each accepted access to a mapped device other than RAM, record the board's device ID, device-relative offset, access size, read or write, and the width-normalized value returned or written by the real access.                                                       | Off     |
| Interrupt line change | At an actual line transition. Record the route and new level: device to PLIC source (including source ID), PLIC to MEIP or SEIP, or CLINT to MTIP or MSIP.                                                                                                                 | On      |
| PC sample             | At a scheduled attempt boundary, record the PC and privilege, or a count of waiting samples.                                                                                                                                                                               | Off     |

Tag each event with the exact completed-attempt count from ADR 0008. An operation
inside attempt `k` is tagged `k` and lines changed by host input between attempts use
the current count. The sink can receive the hart clock's epoch and numeric offset as
separate scalars to preserve exact time without a new timestamp object or a `bigint`
addition for each event. Keep RAM access on its existing fast path. `run()` and
`step()` gain no per-attempt observation work when observation is disabled.

The sink assigns each armed event an increasing sequence number within the current
machine generation before applying retention. This is the order across all kinds,
including events at the same attempt. An MMIO access comes before the line changes it
causes. At the device, publish the access once its actual result or write value is
known, before publishing the resulting transitions. For example, a PLIC claim read
precedes the SEIP deassertion, and an `mtimecmp` write precedes the MTIP change. A
device-to-PLIC transition precedes the PLIC output transitions it causes. Keep existing
device side effects and publication order of the actual interrupt levels. Record a
guest access once the device accepts it, even if a later host callback fails.
Represent unmapped or rejected accesses by the resulting guest trap.

### Passive PC sampling

Sample at a fixed interval in attempts. The sampler uses the attempt count grid
starting at zero. Enabling it selects the first grid point at or after the current
count, and disabling it removes its threshold. The profile implementation in [#117]
chooses the interval. When a sample point is due on a running boundary, service due
device callbacks in ADR 0008 order, perform any wake transition, then sample the PC
and privilege before interrupt entry or fetch. A point is consumed only as execution
advances that attempt.

Fold the next sample point into the hart's existing numeric slow-path threshold.
Keep the device deadline separately and service due sources only against that
deadline. Recompute the combined threshold when the sampler configuration or
deadline changes, when a point is consumed and on clock rebasing. The normal running
path still does one threshold comparison per attempt. Arming changes a sampler setting
on the existing hart and leaves its connections in place.

The `wfi` skip in [#103] uses the device deadline and remaining budget. While waiting,
advance exactly as execution would with the sampler disabled. Count all sample points
in the skipped half-open range `[start, end)` arithmetically and emit one waiting
sample record for the skip, with the first point's attempt and the count. A one-attempt
wait follows the same rule. Resolve a sample at the end boundary with that boundary's
wake state. PC sampling cannot wake the hart, shorten a skip or appear in the
device-only next-deadline getter. The Worker in [#104] takes the same scheduling and
sleep decisions with or without a profile.

### Syscall capture and guest conventions

The Worker sink captures bytes synchronously during trap entry for a Linux U-mode
`ecall`. The handler has yet to execute, so the sink uses the caller's `satp` and
passes the previous privilege to the read-only virtual memory read from [#107]. The
debug read uses RAM for both page tables and data. Observation never re-reads MMIO,
updates PTE A/D bits or raises a guest trap.

Reserve a 256-byte capture slot in each trap record. The capture policy selects the
path arguments or `write` buffer to read. It can describe up to two paths in the
slot, using the whole slot for a single argument or equal halves for two paths.
Each descriptor identifies the register argument and gives the captured byte count,
original length when known, and status. The recorded bytes exclude any path
terminator. Use these statuses:

- **Complete.** A path terminator was found within the allotted bytes, or all
  requested `write` bytes were copied.
- **Truncated.** The allotted space was exhausted before the terminator or before the
  requested length.
- **Unreadable.** The inspection read stopped at an unreadable address before either
  limit. Keep the readable prefix, if any.

For `write`, record the requested length even if the read was truncated or unreadable.
For paths, leave original length absent. Scan only the bytes returned into the slot,
and use the first terminator if it precedes an unreadable byte. Zero-length writes
complete without a read. No capture reads more than the slot permits.

Keep the guest conventions in DOM-free modules under `packages/web/src/observation/`.
This includes the Linux RV32 syscall and errno tables, the syscall capture policy,
SBI extension and function names, symbol lookup, and the explanation tables. The
Worker imports the capture policy and syscall metadata from those modules. The main
thread formats the captured bytes and decodes and pairs events. This uses the package
direction in ADR 0001.

### Bounded recording and gaps

Use separate fixed-capacity Worker buffers for traps (entry and return together),
`satp` writes, WFI wait and wake together, MMIO, line changes and PC samples.
Each buffer has preallocated fields for its event records. Use a common header
of kind, sequence and attempt count, a fixed numeric payload for the kind and
the byte slot and capture metadata for trap records. Store fields in reusable
arrays and avoid constructing an object or an argument array for each event.
Use exact counters, with numeric low words and a carry or epoch for long runs.
Allocate batch payloads only at drain time.

In each drain interval, retain the first record in each group and use the other
slots for the newest records in that group. On overflow, evict the oldest record
after the first from that group. Size each buffer with at least two slots.
The first record preserves context from the start of the interval, and the rolling
records preserve recent activity. MMIO pressure uses only the MMIO slots.

In the global sequence, put a gap marker wherever a run of dropped events falls
between retained events, including before the first or after the last. Each gap
carries the inclusive first and last sequence of the run and counts by lost kind.
Merge only adjacent runs of missing sequences. The counts place every lost event
of each kind relative to every retained event. They leave the order of kinds
_within_ a run of entirely missing records unspecified. For example, a retained
trap entry at sequence 10, a lost trap return at 11, a retained line change at
12 and a retained trap return at 13 place a trap gap at 11. The trap decoder
invalidates the pending entry at the gap before seeing the return at 13.

Keep the gap metadata bounded with the record storage. With `N` retained records
there are at most `N + 1` gaps. One implementation uses a preallocated global
retention list with a gap before each retained slot and one after the tail.
On eviction, merge the evicted sequence and its adjacent gaps at that position
before reusing the slot. Appending new events preserves every existing gap's
position. Report per-kind totals for the drain interval as well as the positioned
gaps. A decoder clears pending pairings when a gap includes a kind it pairs.

### Arming, history and Worker messages

Initialize the armed mask once with trap entry, trap return, `satp` write, WFI wait
and wake, and interrupt line changes. MMIO stays off initially because even console
output can generate an LSR polling access for each byte. The devices view arms
MMIO and indicates that it records accesses from that point. Starting a profile
arms PC samples, including when started before boot.

A request to change the armed mask takes effect at a Worker command boundary and
replies with the resulting mask using the request ID from [#90]. Retain data
already recorded under the previous mask. A disabled interval is an observation
boundary for decoders that need continuous coverage. The acknowledgement locates
the change at the next event sequence. Apply it after the accompanying batch and
before any event at that sequence so decoders can end pending pairings there.

On successful `load`, `boot` or `reset`, start a new machine generation with empty
Worker buffers and drop counts, restart sequencing, and clear the UI history and
decoder state. Keep the armed mask, applying it to the new or reset board before the
first slice or step. A pre-boot profile thus samples the new guest from the start.
If an image is rejected and the old machine is preserved, keep its generation.

Drain observations with the regular state messages, including command replies and
the slice that stops execution. Each batch carries the machine generation, the
globally ordered records and gaps, per-kind drop counts and the next sequence as a
watermark. Snapshots describe state at that watermark, including effects already
reflected in the accompanying events. State replies echo the originating request ID.
Periodic and slice-driven state messages carry no request ID. The UI uses request
IDs to match replies and the machine generation to clear histories and reject stale
batches. Batches are plain structured-cloneable payloads under ADR 0004. Transfer
batch-owned buffers when useful, leaving the recorder storage in the Worker.

Keep bounded event history and bounded view state on the main thread even for hidden
views. Switching views retains that history and leaves the armed mask in place.
Trim old records within each group's history, keep their gaps meaningful relative
to retained records, and invalidate pending pairings when their required history
is lost. Show recorder drops by kind. Keep arming boundaries in the retained
history and replay them along with records and gaps. Between any two retained
records, coalesce arming boundaries by taking the union of the kinds changed at
each boundary. A kind that is disarmed and rearmed within the interval still
marks a coverage interruption, so decoders end pending pairings that depend on
that kind. Apply the same bound before the first and after the last retained record.

### Performance targets

Compare time to the first BusyBox prompt in the Node boot test
(`pnpm test:boot`), using the pinned RV32 images, the same Node version, host and
execution settings, and a fresh process for each trial. Measure from first execution
to the prompt byte on UART, excluding image loading and the subsequent shell
round trip. Alternate at least five trials per configuration on an otherwise idle
host and report medians, ranges and attempts to the prompt. Measure the base
revision and the new revision with observation off and with the default kinds on.
In the enabled run exercise the actual recorder and default capture policy as
they become available. Apply the same drain schedule at equivalent attempt
boundaries in the two new configurations.

The first baseline at `de74485768ba38d5c990c95b2a65fad6885986e9` was a
median of 10.51 s (range 10.21–10.68 s, five trials) on Node 26.14.0 in a
Linux x86-64 sandbox. The prompt arrived at 59,631,526 attempts in every trial.
This measures the original interpreter. Re-measure the base when testing later
implementations, since changes such as the idle skip can change boot cost.

Aim for the observation-off median to exceed the pre-change median by at most
the spread between the fastest and slowest pre-change trial. Aim for the default
mask to add at most 10% to the disabled median. If a later PR misses a target,
report the measured cost and reason in that PR and revisit the target or the
default mask. The PR can proceed while the target is under review. Record any
change to this decision in a new ADR.

## Alternatives considered

- **Separate hooks and subscriptions per view.** These duplicate capture rules and
  order events differently, and hidden views miss boot events.
- **An interrupt-source deadline for profiling.** It would limit idle skips and
  affect the Worker's sleep schedule.
- **One global ring or per-kind drop totals alone.** The former lets frequent MMIO
  evict traps. The latter cannot prevent a decoder from pairing across an
  interior loss.
- **Read syscall arguments in the UI or at batch time.** The caller's memory may
  have changed by then, and the UI has no direct access to guest memory.
- **A separate guest-decoder package.** The Worker and main thread already share
  the web package, so a new dependency boundary would add no isolation needed by M4.

## Consequences

With observation disabled, each event site costs one callback check. RAM keeps
its fast path, and `run()` and `step()` retain one threshold comparison per attempt.
An armed PC sampler runs the slow path and recomputes the threshold at each
running sample point. WFI skips count covered sample points in bulk. Syscall
capture can copy up to 256 bytes per captured U-mode `ecall`.

Execution and attempt-driven time follow ADR 0003 with the same inputs and budgets
for any armed mask. ADR 0008's source ordering and interrupt eligibility still
govern execution. Its numeric slow-path threshold can also schedule passive work,
while [#103] and [#104] keep using device deadlines alone for idle skips and sleeps.
The Worker protocol adds request-matched arming and generation-scoped batches under
ADR 0004. Capture and retention cost bounded memory, and a busy interval can lose
events. A decoder can identify the discontinuity and show an unknown result
instead of pairing across it.

[#90]: https://github.com/yasukei/benchtop-riscv/issues/90
[#103]: https://github.com/yasukei/benchtop-riscv/issues/103
[#104]: https://github.com/yasukei/benchtop-riscv/issues/104
[#107]: https://github.com/yasukei/benchtop-riscv/issues/107
[#117]: https://github.com/yasukei/benchtop-riscv/issues/117
