import { EventEmitter, once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { expect, it } from "vitest";
import { bootImages } from "../../packages/machine/src/virt-board.test-support.js";
import {
  encodeB,
  encodeI,
  encodeJ,
  encodeS,
  encodeU,
} from "../../packages/riscv/src/encoding.test-support.js";
import { runVirt } from "../../scripts/run-virt.js";

it("relays raw UART bytes without dropping input beyond the 16-byte FIFO", async ({ signal }) => {
  const images = bootImages([
    encodeU(0x37, 5, 0x1000_0000), // lui t0,0x10000
    encodeI(0x03, 4, 6, 5, 5), // lbu t1,5(t0)  (LSR)
    encodeI(0x13, 7, 6, 6, 1), // andi t1,t1,1
    encodeB(0, 6, 0, -8), // beq t1,zero,read_lsr
    encodeI(0x03, 4, 6, 5, 0), // lbu t1,0(t0)  (RBR)
    encodeS(0, 5, 6, 0), // sb t1,0(t0)       (THR)
    encodeJ(0, -20), // j read_lsr
  ]);
  const bytes = Buffer.from(Array.from({ length: 40 }, (_, index) => 0xe0 + (index % 32)));
  const input = new PassThrough();
  input.end(bytes);

  const stop = new AbortController();
  const received: Buffer[] = [];
  let size = 0;
  const output = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, done) {
      received.push(chunk);
      size += chunk.length;
      setImmediate(() => {
        done();
        if (size >= bytes.length) stop.abort();
      });
    },
  });

  await runVirt(images, input, output, AbortSignal.any([signal, stop.signal]));
  expect(Buffer.concat(received)).toEqual(bytes);
});

it("exits on Ctrl+] with a full guest FIFO and blocked stdout", async ({ signal }) => {
  const images = bootImages([
    encodeU(0x37, 5, 0x1000_0000), // lui t0,0x10000
    encodeI(0x03, 4, 6, 5, 5), // lbu t1,5(t0) (LSR)
    encodeI(0x13, 7, 6, 6, 1), // andi t1,t1,1
    encodeB(0, 6, 0, -8), // Wait for data to be queued.
    encodeS(0, 5, 0, 0), // sb zero,0(t0) (THR)
    encodeJ(0, 0), // j . (never read RBR)
  ]);
  const input = new PassThrough();
  input.write(Buffer.alloc(40, 0x61));
  const written = new EventEmitter();
  const blocked = once(written, "write");
  const output = new Writable({
    highWaterMark: 1,
    write() {
      written.emit("write");
      // Leave the write pending so stdout never drains.
    },
  });

  try {
    const running = runVirt(images, input, output, signal, true);
    const first = await Promise.race([blocked.then(() => "write"), running.then(() => "exit")]);
    expect(first).toBe("write");
    input.write(Buffer.of(0x1d)); // Ctrl+]
    await running;
    expect(signal.aborted).toBe(false);
  } finally {
    output.destroy();
    input.destroy();
  }
});
