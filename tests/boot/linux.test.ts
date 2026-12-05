import { fileURLToPath } from "node:url";
import { setImmediate } from "node:timers/promises";
import { createVirtBoard } from "@benchtop-riscv/machine";
import type { VirtBoard } from "@benchtop-riscv/machine";
import { expect, it } from "vitest";
import { readVirtImages } from "../../scripts/run-virt.js";

const fixture = fileURLToPath(new URL("../fixtures/linux-rv32/", import.meta.url));
const dtbGrowthMargin = 16 * 1024; // The reservation specified for the virt board in #78.
const handoffBudget = 10_000_000;
const bootBudget = 100_000_000; // Includes firmware, Linux, and the shell round trip.
const sliceAttempts = 250_000;
const prompt = "\nbenchtop-riscv:# ";
const supervisorTimerInterrupt = 5;
const idleTimerInterruptLimit = 16; // More than twice the measured 7 per virtual second.

function readWord(board: VirtBoard, address: number): number {
  const word = board.readWord(address);
  if (word === undefined) throw new Error(`Unreadable RAM word at 0x${address.toString(16)}`);
  return word;
}

function dtbTotalSize(board: VirtBoard, address: number): number {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(readWord(board, address));
  header.writeUInt32LE(readWord(board, address + 4), 4);
  expect(header.readUInt32BE(0), "FDT magic").toBe(0xd00d_feed);
  const totalsize = header.readUInt32BE(4);
  expect(totalsize, "FDT totalsize includes the full header").toBeGreaterThanOrEqual(40);
  return totalsize;
}

it("boots the pinned RV32 guest, idles, and executes a shell command over UART", async ({
  signal,
}) => {
  const images = readVirtImages(fixture);
  let transcript = "";
  let promptAttempts = 0;
  let promptMs = 0;
  let started = 0;

  const board = createVirtBoard({
    onTransmit(byte) {
      transcript += String.fromCharCode(byte);
      if (promptAttempts === 0 && transcript.endsWith(prompt)) {
        // MMIO runs before the hart counts the instruction that sends this byte.
        promptAttempts = Number(board.hart.getAttemptCount()) + 1;
        promptMs = performance.now() - started;
      }
    },
  });
  board.load(images);

  const { hart } = board;
  const dtbAddress = hart.x[11]! >>> 0;
  const infoAddress = hart.x[12]! >>> 0;
  const nextAddress = readWord(board, infoAddress + 8); // fw_dynamic_info.next_addr
  const initialSize = dtbTotalSize(board, dtbAddress);
  // Bound the documented reservation by the next actual allocation on the default board.
  const dtbEnd = Math.min(dtbAddress + initialSize + dtbGrowthMargin, infoAddress);

  // Inspect the exact handoff boundary before the kernel executes its first instruction.
  let attempts = 0;
  started = performance.now();
  while (hart.pc !== nextAddress && attempts < handoffBudget) {
    const stop = hart.step();
    if (stop.kind !== "budget") throw new Error(`Hart stopped at handoff: ${stop.kind}`);
    attempts++;
  }
  expect(hart.pc, `OpenSBI handoff within ${handoffBudget} attempts\n${transcript}`).toBe(
    nextAddress,
  );
  expect(hart.privilege, "OpenSBI enters S-mode at next_addr").toBe(1);

  // OpenSBI v1.7 include/sbi/sbi_scratch.h: mscratch points at sbi_scratch
  // outside M-mode. Take the pointer here, then read the fields after boot so a later
  // slice ending inside an SBI trap handler cannot affect which memory we inspect.
  const scratch = hart.debugReadCsr(0x340);
  if (scratch === undefined) throw new Error("Missing mscratch CSR");
  const handedOffDtb = hart.x[11]! >>> 0;
  expect(handedOffDtb, "DTB passed in a1 stays in the reserved region").toBeGreaterThanOrEqual(
    dtbAddress,
  );
  expect(handedOffDtb + 40, "DTB header fits in the reserved region").toBeLessThanOrEqual(dtbEnd);
  const observedSize = dtbTotalSize(board, handedOffDtb);
  expect(
    handedOffDtb + observedSize,
    "OpenSBI's DTB fixups fit in the reserved region",
  ).toBeLessThanOrEqual(dtbEnd);

  const runUntil = async (condition: () => boolean, stage: string) => {
    while (!condition() && attempts < bootBudget) {
      await setImmediate(undefined, { signal });
      const slice = Math.min(sliceAttempts, bootBudget - attempts);
      const stop = board.run(slice);
      if (stop.kind !== "budget") throw new Error(`Virt board stopped: ${stop.kind}`);
      attempts += slice;
    }
    expect(condition(), `${stage} within ${bootBudget} attempts\n${transcript.slice(-4096)}`).toBe(
      true,
    );
  };

  await runUntil(() => promptAttempts > 0, "BusyBox prompt");
  expect(transcript).toMatch(/^OpenSBI v[^\r\n]+\r?$/m);
  expect(transcript).toMatch(/^BusyBox .*built-in shell \(ash\)\r?$/m);

  // fw_start and fw_size are the first two RV32 words of sbi_scratch.
  const firmwareBase = readWord(board, scratch);
  const firmwareSize = readWord(board, scratch + 4);
  expect(firmwareBase).toBe(0x8000_0000);
  expect(scratch).toBeGreaterThanOrEqual(firmwareBase);
  expect(scratch + 8).toBeLessThanOrEqual(firmwareBase + firmwareSize);
  expect(
    firmwareSize,
    "OpenSBI runtime footprint fits in the recorded allocation",
  ).toBeLessThanOrEqual(images.firmware.runtimeSize);
  const bannerBase = /^Firmware Base\s+: (0x[\da-f]+)\r?$/im.exec(transcript)?.[1];
  const bannerSizeKiB = /^Firmware Size\s+: (\d+) KB\r?$/m.exec(transcript)?.[1];
  expect(Number(bannerBase)).toBe(firmwareBase);
  expect(Number(bannerSizeKiB)).toBe(Math.floor(firmwareSize / 1024));

  await runUntil(() => hart.waiting, "Linux idle WFI");
  expect(hart.privilege, "Linux idles in S-mode").toBe(1);

  let idleTimerInterrupts = 0;
  hart.connectObserver({
    onTrapEntry(_epoch, _offset, interrupt, cause) {
      if (interrupt && cause === supervisorTimerInterrupt) idleTimerInterrupts++;
    },
  });
  const idleStart = board.attemptCount;
  const idleStop = board.run(Number(board.virtualAttemptsPerSecond));
  hart.connectObserver(undefined);
  expect(idleStop.kind).toBe("budget");
  expect(board.attemptCount - idleStart).toBe(board.virtualAttemptsPerSecond);
  console.info(`Idle supervisor timer interrupts in one virtual second: ${idleTimerInterrupts}`);
  expect(idleTimerInterrupts, "Idle supervisor timer interrupts per virtual second").toBeLessThan(
    idleTimerInterruptLimit,
  );

  const replyStart = transcript.length;
  const command = Buffer.from("echo a$((1+1))b\r");
  expect(board.pushInput(command), "whole command fits in the UART FIFO").toBe(command.length);
  await runUntil(
    () => /(?:^|\n)a2b\r?\nbenchtop-riscv:# /.test(transcript.slice(replyStart)),
    "Shell command result followed by a new prompt",
  );

  console.info(
    `BusyBox prompt: ${promptAttempts} attempts in ${(promptMs / 1000).toFixed(2)} s; ` +
      `DTB: ${initialSize} -> ${observedSize} bytes; OpenSBI: ${firmwareSize} bytes`,
  );
});
