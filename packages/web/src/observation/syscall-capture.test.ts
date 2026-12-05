import { ObservationKind } from "@benchtop-riscv/core";
import { expect, it, vi } from "vitest";
import { ObservationRecorder } from "./recorder.js";
import { syscallCaptureSize } from "./syscall-capture.js";

const { TrapEntry } = ObservationKind;
const userBuffer = 0x5000;

function captureSetup(reader: (address: number, buffer: Uint8Array) => number) {
  const recorder = new ObservationRecorder(2);
  recorder.setSyscallMemoryReader(reader);
  const enter = (call: number, a0: number, a1: number, a2: number, a3 = 0, a4 = 0, a5 = 0) =>
    recorder.observer.onTrapEntry!(
      0n,
      10,
      false,
      8,
      0,
      0x1000,
      0,
      1,
      0,
      1,
      a0,
      a1,
      a2,
      a3,
      a4,
      a5,
      0,
      call,
    );
  const drain = () => recorder.drain(1).entries;
  return { enter, drain };
}

it("captures a path up to the first NUL even when the read stops early", () => {
  const data = Uint8Array.of(47, 98, 105, 110, 0, 99);
  const reader = vi.fn((_address: number, buffer: Uint8Array) => {
    buffer.set(data);
    return data.length;
  });
  const { enter, drain } = captureSetup(reader);
  enter(56, 0xffff_ff9c, userBuffer, 0);
  expect(drain()).toMatchObject([
    { kind: TrapEntry, captures: [{ argument: 1, bytes: data.slice(0, 4), status: "complete" }] },
  ]);
  expect(reader.mock.calls[0]?.[0]).toBe(userBuffer);
  expect(reader.mock.calls[0]?.[1]).toHaveLength(syscallCaptureSize);
});

it("marks a full path slot truncated with an unknown length", () => {
  const { enter, drain } = captureSetup((_address, buffer) => {
    buffer.fill(0xff);
    return buffer.length;
  });
  enter(221, userBuffer, 0, 0);
  expect(drain()[0]).toMatchObject({
    captures: [
      { argument: 0, bytes: new Uint8Array(syscallCaptureSize).fill(0xff), status: "truncated" },
    ],
  });
  expect(drain()).toEqual([]);
});

it("shares the slot between two paths and stops each read at its own limit", () => {
  const limit = syscallCaptureSize / 2;
  const reader = vi.fn((address: number, buffer: Uint8Array) => {
    buffer.fill(address === userBuffer ? 65 : 66);
    return buffer.length;
  });
  const { enter, drain } = captureSetup(reader);
  enter(276, 0, userBuffer, 0, userBuffer + limit);
  expect(drain()[0]).toMatchObject({
    captures: [
      { argument: 1, bytes: new Uint8Array(limit).fill(65), status: "truncated" },
      { argument: 3, bytes: new Uint8Array(limit).fill(66), status: "truncated" },
    ],
  });
  expect(reader.mock.calls.map(([address, buffer]) => [address, buffer.length])).toEqual([
    [userBuffer, limit],
    [userBuffer + limit, limit],
  ]);
});

it.each([3, syscallCaptureSize, syscallCaptureSize + 100, 0xffff_ffff])(
  "captures a write of %i bytes with its requested length",
  (length) => {
    const reader = vi.fn((_address: number, buffer: Uint8Array) => {
      buffer.fill(88);
      buffer[1] = 0; // A NUL in a write buffer is data.
      return buffer.length;
    });
    const { enter, drain } = captureSetup(reader);
    enter(64, 1, userBuffer, length);
    const size = Math.min(length, syscallCaptureSize);
    const bytes = new Uint8Array(size).fill(88);
    bytes[1] = 0;
    expect(drain()[0]).toMatchObject({
      captures: [
        {
          argument: 1,
          bytes,
          originalLength: length,
          status: length === size ? "complete" : "truncated",
        },
      ],
    });
    expect(reader.mock.calls[0]?.[1]).toHaveLength(size);
  },
);

it("preserves a readable prefix and distinguishes unreadable pointers and empty writes", () => {
  const reader = vi.fn((address: number, buffer: Uint8Array) => {
    if (address !== userBuffer) return 0;
    buffer[0] = 47;
    return 1;
  });
  const { enter, drain } = captureSetup(reader);
  enter(56, 0, 0, 0);
  enter(64, 1, userBuffer, 4);
  expect(drain()).toMatchObject([
    { captures: [{ argument: 1, bytes: new Uint8Array(), status: "unreadable" }] },
    {
      captures: [
        { argument: 1, bytes: Uint8Array.of(47), originalLength: 4, status: "unreadable" },
      ],
    },
  ]);

  enter(64, 1, 0, 0);
  expect(drain()).toMatchObject([
    { captures: [{ argument: 1, bytes: new Uint8Array(), originalLength: 0, status: "complete" }] },
  ]);
  expect(reader).toHaveBeenCalledTimes(2);
});

it("keeps drained bytes independent and discards capture metadata when a slot is reused", () => {
  const { enter, drain } = captureSetup((_address, buffer) => {
    buffer.fill(65);
    return buffer.length;
  });
  enter(64, 1, userBuffer, 1);
  enter(64, 1, userBuffer, 1);
  enter(63, 1, userBuffer, 1); // Evict the write in the rolling slot.
  const first = drain();
  expect(first).toMatchObject([{ kind: TrapEntry }, { kind: "gap" }, { kind: TrapEntry }]);
  expect(first[2]).not.toHaveProperty("captures");
  enter(63, 1, userBuffer, 1);
  expect(drain()[0]).not.toHaveProperty("captures");
  expect(first[0]).toMatchObject({ captures: [{ bytes: Uint8Array.of(65), status: "complete" }] });
});

it("finds the fanotify pathname after both RV32 words of its 64-bit mask", () => {
  const reader = vi.fn((_address: number, buffer: Uint8Array) => {
    buffer[0] = 0;
    return 1;
  });
  const { enter, drain } = captureSetup(reader);
  enter(263, 3, 0, 1, 0, 4, userBuffer);
  expect(reader.mock.calls[0]?.[0]).toBe(userBuffer);
  expect(drain()[0]).toMatchObject({
    captures: [{ argument: 5, bytes: new Uint8Array(), status: "complete" }],
  });
});

const iovecAddress = 0x4000;
const secondBuffer = 0x6000;

function writevSetup(
  vectors: readonly (readonly [address: number, length: number])[],
  data: ReadonlyMap<number, Uint8Array>,
  readableHeaderBytes = vectors.length * 8,
) {
  const headers = new DataView(new ArrayBuffer(vectors.length * 8));
  vectors.forEach(([address, length], index) => {
    headers.setUint32(index * 8, address, true);
    headers.setUint32(index * 8 + 4, length, true);
  });
  const memory = new Map(data);
  memory.set(iovecAddress, new Uint8Array(headers.buffer, 0, readableHeaderBytes));
  const reader = vi.fn((address: number, buffer: Uint8Array) => {
    const bytes = memory.get(address)?.subarray(0, buffer.length);
    if (!bytes) return 0;
    buffer.set(bytes);
    return bytes.length;
  });
  const { enter, drain } = captureSetup(reader);
  return {
    capture(vectorCount = vectors.length) {
      enter(66, 1, iovecAddress, vectorCount);
      const entry = drain()[0];
      return entry?.kind === TrapEntry ? entry.captures : undefined;
    },
    readLengths() {
      return reader.mock.calls.map(([, buffer]) => buffer.length);
    },
  };
}

it("captures writev data in vector order, skips empty vectors, and preserves NUL bytes", () => {
  const data = new Map([
    [userBuffer, Uint8Array.of(98, 105)],
    [secondBuffer, Uint8Array.of(110, 0)],
  ]);
  const { capture, readLengths } = writevSetup(
    [
      [userBuffer, 2],
      [0, 0],
      [secondBuffer, 2],
    ],
    data,
  );
  expect(capture()).toEqual([
    { argument: 1, bytes: Uint8Array.of(98, 105, 110, 0), originalLength: 4, status: "complete" },
  ]);
  expect(readLengths()).toEqual([24, 2, 2]);
});

it("counts iovec headers against the read budget and preserves lengths above 32 bits", () => {
  const first = Uint8Array.of(47);
  const second = new Uint8Array(syscallCaptureSize).fill(65);
  const data = new Map([
    [userBuffer, first],
    [secondBuffer, second],
  ]);
  const { capture, readLengths } = writevSetup(
    [
      [userBuffer, 1],
      [secondBuffer, 0xffff_ffff],
    ],
    data,
  );
  const captured = new Uint8Array(syscallCaptureSize - 16).fill(65);
  captured.set(first);
  expect(capture()).toEqual([
    { argument: 1, bytes: captured, originalLength: 0x1_0000_0000, status: "truncated" },
  ]);
  expect(readLengths()).toEqual([16, 1, syscallCaptureSize - 17]);
});

it("bounds large vector lists while leaving room for the data prefix", () => {
  const data = new Uint8Array(syscallCaptureSize).fill(65);
  const vectors = Array.from({ length: 16 }, () => [userBuffer, data.length] as const);
  const { capture, readLengths } = writevSetup(vectors, new Map([[userBuffer, data]]));

  expect(capture(0xffff_ffff)).toEqual([
    { argument: 1, bytes: data.slice(0, 128), status: "truncated" },
  ]);
  expect(readLengths()).toEqual([128, 128]);
});

it("retains bytes from readable headers when the next iovec header is incomplete", () => {
  const data = Uint8Array.of(65);
  const { capture, readLengths } = writevSetup(
    [
      [userBuffer, 1],
      [secondBuffer, 1],
    ],
    new Map([[userBuffer, data]]),
    12,
  );

  expect(capture()).toEqual([{ argument: 1, bytes: data, status: "unreadable" }]);
  expect(readLengths()).toEqual([16, 1]);
});

it("stops at unreadable data and keeps the length from the readable iovec table", () => {
  const data = Uint8Array.of(65);
  const { capture, readLengths } = writevSetup(
    [
      [userBuffer, 2],
      [secondBuffer, 2],
    ],
    new Map([
      [userBuffer, data],
      [secondBuffer, Uint8Array.of(66, 67)],
    ]),
  );

  expect(capture()).toEqual([
    { argument: 1, bytes: data, originalLength: 4, status: "unreadable" },
  ]);
  expect(readLengths()).toEqual([16, 2]);
});

it("completes a zero-length vector list without a memory read", () => {
  const { capture, readLengths } = writevSetup([], new Map());
  expect(capture()).toEqual([
    { argument: 1, bytes: new Uint8Array(), originalLength: 0, status: "complete" },
  ]);
  expect(readLengths()).toEqual([]);
});
