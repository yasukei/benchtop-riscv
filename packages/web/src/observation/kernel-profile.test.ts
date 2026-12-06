import { ObservationKind, pcSampleMask } from "@benchtop-riscv/core";
import type { ObservationBatch, PcSample, Privilege } from "@benchtop-riscv/core";
import { expect, it, vi } from "vitest";
import { parseGuestSymbols } from "./guest-symbols.js";
import { ObservationHistory } from "./history.js";
import { KernelProfile } from "./kernel-profile.js";

const symbols = {
  firmware: parseGuestSymbols("00000000 20 fw_start\n"),
  kernel: parseGuestSymbols("c0000000 10 kernel_entry\nc0000020 20 setup_arch\n"),
};
const sample = (privilege: Privilege, pc: number, paged = false): PcSample => ({
  waiting: false,
  privilege,
  pc,
  paged,
});

it("symbolizes privilege and address space, combines samples by function and counts waits", () => {
  const profile = new KernelProfile();
  profile.record(sample(3, 0x8000_0004, true));
  profile.record(sample(1, 0x8040_0020));
  profile.record(sample(1, 0xc000_0030, true));
  profile.record(sample(1, 0xc000_003c, true));
  profile.record(sample(1, 0xc000_0004, true));
  profile.record(sample(1, 0xc000_0014, true)); // gap after kernel_entry
  profile.record(sample(1, 0xc000_0004)); // wrong space with MMU off
  profile.record(sample(1, 0x8040_0004, true)); // wrong space with MMU on
  profile.record(sample(0, 0xc000_0004, true));
  profile.record({ waiting: true, count: 16 });
  expect(profile.status()).toEqual({ total: 25n, dropped: 0n });
  expect(profile.table(symbols)).toMatchObject([
    { name: "OpenSBI", rows: [{ name: "fw_start", samples: "1", share: "4.00%" }] },
    {
      name: "Linux kernel",
      rows: [
        { name: "setup_arch", samples: "3", share: "12.00%" },
        { name: "kernel_entry", samples: "1", share: "4.00%" },
        { name: "Unresolved addresses", samples: "3", share: "12.00%" },
      ],
    },
    { name: "User programs", rows: [{ name: "All user programs", samples: "1", share: "4.00%" }] },
    { name: "Idle", rows: [{ name: "Waiting in WFI", samples: "16", share: "64.00%" }] },
  ]);
});

it("bounds address storage and preserves sample totals when it fills", () => {
  const profile = new KernelProfile(1);
  profile.record(sample(1, 0x8040_0004));
  profile.record(sample(1, 0xc000_0004, true));
  profile.record(sample(1, 0x8040_0008));
  profile.record(sample(3, 0x8000_0000));
  profile.addDropped(1n);
  expect(profile.status()).toEqual({ total: 4n, dropped: 1n });
  expect(profile.table(symbols)).toMatchObject([
    { name: "OpenSBI", rows: [{ name: "Other addresses (storage limit)", samples: "1" }] },
    {
      name: "Linux kernel",
      rows: [
        { name: "kernel_entry", samples: "2", share: "50.00%" },
        { name: "Other addresses (storage limit)", samples: "1", share: "25.00%" },
      ],
    },
  ]);
  profile.clear();
  expect(profile.status()).toEqual({ total: 0n, dropped: 0n });
  expect(profile.table(symbols)).toEqual([]);
});

it("keeps a hidden profile across batches and arming changes, and clears it on generation change", () => {
  const history = new ObservationHistory(2);
  const { PcSample } = ObservationKind;
  const batch: ObservationBatch = {
    generation: 1,
    entries: [
      {
        kind: PcSample,
        sequence: 0n,
        attempt: 0n,
        waiting: false,
        privilege: 3,
        pc: 0x8000_0004,
        paged: false,
      },
      { kind: "gap", firstSequence: 1n, lastSequence: 1n, dropped: { [PcSample]: 1n } },
      { kind: PcSample, sequence: 2n, attempt: 4096n, waiting: true, count: 4 },
    ],
    dropped: { [PcSample]: 1n },
    nextSequence: 3n,
  };
  history.accept(batch, { mask: 0, changedMask: pcSampleMask, sequence: 3n }, true);
  const empty = { generation: 1, entries: [], dropped: {}, nextSequence: 3n };
  history.accept(empty, { mask: pcSampleMask, changedMask: pcSampleMask, sequence: 3n }, true);
  expect(history.profileStatus()).toEqual({ mask: pcSampleMask, total: 5n, dropped: 1n });
  expect(history.profileTable(symbols)).toHaveLength(2);
  history.accept({ ...empty, generation: 2, nextSequence: 0n }, undefined, true);
  expect(history.accept(batch, undefined, true)).toBe(false);
  expect(history.profileStatus()).toEqual({ mask: pcSampleMask, total: 0n, dropped: 0n });
  expect(history.profileTable(symbols)).toEqual([]);
});

it("reuses function rankings when only idle or user sample counts change", () => {
  const kernel = { ...symbols.kernel, lookup: vi.fn(symbols.kernel.lookup) };
  const profileSymbols = { ...symbols, kernel };
  const profile = new KernelProfile();
  profile.record(sample(1, 0xc000_0004, true));
  expect(profile.table(profileSymbols)[0]?.rows[0]?.share).toBe("100.00%");
  profile.record({ waiting: true, count: 2 });
  profile.record(sample(0, 0x1000));
  const result = profile.table(profileSymbols);
  expect(result[0]?.rows[0]?.share).toBe("25.00%");
  expect(result.at(-1)?.rows[0]?.share).toBe("50.00%");
  expect(kernel.lookup).toHaveBeenCalledOnce();
});
