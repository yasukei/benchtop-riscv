import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import type { Readable, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { createVirtBoard } from "@benchtop-riscv/machine";
import type { VirtBootImages } from "@benchtop-riscv/machine";

const usage = "Usage: pnpm run:virt <image-directory>\n";
const exitKey = 0x1d; // Ctrl+]
const terminalQueueLimit = 64 * 1024;
const sliceAttempts = 250_000;

export function readVirtImages(directory: string): VirtBootImages {
  const read = (name: string) => readFileSync(join(directory, name));
  const footprint: unknown = JSON.parse(read("firmware-footprint.json").toString("utf8"));
  if (
    typeof footprint !== "object" ||
    footprint === null ||
    !("runtimeSize" in footprint) ||
    typeof footprint.runtimeSize !== "number"
  ) {
    throw new Error("firmware-footprint.json must contain a numeric runtimeSize");
  }

  return {
    firmware: {
      format: "raw",
      bytes: gunzipSync(read("fw_dynamic.bin.gz")),
      runtimeSize: footprint.runtimeSize,
    },
    kernel: gunzipSync(read("Image.gz")),
    initramfs: gunzipSync(read("rootfs.cpio.gz")),
    bootargs: "console=ttyS0,115200",
  };
}

/** Run the board with binary streams, yielding between slices for host I/O. */
export async function runVirt(
  images: VirtBootImages,
  input: Readable,
  output: Writable,
  signal: AbortSignal,
  interactive = false,
): Promise<void> {
  const transmitted: number[] = [];
  const board = createVirtBoard({ onTransmit: (byte) => transmitted.push(byte) });
  board.load(images);

  const escape = new AbortController();
  const stopSignal = interactive ? AbortSignal.any([signal, escape.signal]) : signal;
  let pending: Buffer = Buffer.alloc(0);
  // Keep reading the terminal so the escape works even when the guest is stuck or stdout is full.
  const onInput = (chunk: Buffer) => {
    if (chunk.includes(exitKey)) {
      escape.abort();
      return;
    }
    const room = terminalQueueLimit - pending.length;
    if (room > 0) pending = Buffer.concat([pending, chunk.subarray(0, room)]);
  };

  if (interactive) input.on("data", onInput);
  try {
    while (!stopSignal.aborted) {
      if (!interactive && pending.length === 0) {
        pending = (input.read() as Buffer | null) ?? pending;
      }
      if (pending.length) {
        pending = pending.subarray(board.pushInput(pending));
      }

      const stop = board.run(sliceAttempts);
      if (stop.kind !== "budget") {
        const detail = stop.kind === "fatal" ? stop.message : stop.kind;
        throw new Error(`Virt board stopped: ${detail}`);
      }
      if (transmitted.length) {
        const ready = output.write(Buffer.from(transmitted));
        transmitted.length = 0;
        if (!ready) await once(output, "drain", { signal: stopSignal });
      }
      await setImmediate();
    }
  } catch (error) {
    if (!(stopSignal.aborted && error instanceof Error && error.name === "AbortError")) {
      throw error;
    }
  } finally {
    if (interactive) {
      input.off("data", onInput);
      input.pause();
    }
  }
}

async function main(args: readonly string[]): Promise<number> {
  const [directory] = args;
  if (args.length === 1 && directory === "--help") {
    process.stdout.write(usage);
    return 0;
  }
  if (args.length !== 1 || !directory) {
    process.stderr.write(usage);
    return 1;
  }

  const { stdin, stdout, stderr } = process;
  const controller = new AbortController();
  const stop = () => controller.abort();
  const stopWithError = (error: Error) => controller.abort(error);
  const interactive = stdin.isTTY === true;
  const wasRaw = stdin.isRaw;
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  stdin.on("error", stopWithError);
  stdout.on("error", stopWithError);

  try {
    const images = readVirtImages(resolve(process.env.INIT_CWD ?? process.cwd(), directory));
    if (interactive) stdin.setRawMode(true);
    await runVirt(images, stdin, stdout, controller.signal, interactive);
    const reason: unknown = controller.signal.reason;
    if (reason instanceof Error && reason.name !== "AbortError") throw reason;
    return 0;
  } catch (error) {
    stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    if (interactive && stdin.isRaw !== wasRaw) stdin.setRawMode(wasRaw);
    stdin.pause();
    stdin.off("error", stopWithError);
    stdout.off("error", stopWithError);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
