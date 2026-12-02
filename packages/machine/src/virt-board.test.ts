import { describe, expect, it } from "vitest";
import { cells, readDtb, strings } from "./dtb.test-support.js";
import { createVirtBoard } from "./index.js";
import type { VirtBoard } from "./index.js";
import { bootImages, linuxImage } from "./virt-board.test-support.js";

const ramBase = 0x8000_0000;
const kernelBase = 0x8040_0000;
const firmwareLimit = kernelBase - ramBase;
const ramSize = 8 * 1024 * 1024;
const dtbMargin = 16 * 1024;

function readDtbFromRam(board: VirtBoard) {
  const address = board.hart.x[11]! >>> 0;
  const header = new DataView(new ArrayBuffer(8));
  header.setUint32(0, board.readWord(address)!, true);
  header.setUint32(4, board.readWord(address + 4)!, true);
  expect(header.getUint32(0)).toBe(0xd00d_feed);
  const size = header.getUint32(4);
  const buffer = new ArrayBuffer(Math.ceil(size / 4) * 4);
  const view = new DataView(buffer);
  for (let offset = 0; offset < size; offset += 4) {
    view.setUint32(offset, board.readWord(address + offset)!, true);
  }
  return { ...readDtb(new Uint8Array(buffer, 0, size)), address, size };
}

function elfFirmware(
  options: {
    dynamic?: boolean;
    linkedBase?: number;
    virtualBase?: number;
    entry?: number;
    dataAddress?: number;
    dataSize?: number;
    runtimeSize?: number;
  } = {},
) {
  const {
    dynamic = false,
    linkedBase = dynamic ? 0 : ramBase,
    virtualBase = dynamic ? linkedBase : 0x1000,
    entry = virtualBase + 4,
    dataAddress = linkedBase + 0x20,
    dataSize = 12,
    runtimeSize = 0x40,
  } = options;
  const bytes = new Uint8Array(160);
  const view = new DataView(bytes.buffer);
  const u16 = (offset: number, value: number) => view.setUint16(offset, value, true);
  const u32 = (offset: number, value: number) => view.setUint32(offset, value, true);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
  u16(16, dynamic ? 3 : 2); // ET_DYN or ET_EXEC
  u16(18, 243); // EM_RISCV
  u32(20, 1);
  u32(24, entry);
  u32(28, 52);
  u16(40, 52);
  u16(42, 32);
  u16(44, 2);
  [1, 128, virtualBase, linkedBase, 8, 8, 5].forEach((word, index) => u32(52 + 4 * index, word));
  [1, 136, virtualBase + 0x1000, dataAddress, dataSize === 0 ? 0 : 4, dataSize, 6].forEach(
    (word, index) => u32(84 + 4 * index, word),
  );
  u32(128, 0x0000_0013); // nop
  u32(132, 0x3010_20f3); // csrr x1, misa (M-mode only).
  u32(136, 0x1234_5678);
  return { format: "elf" as const, bytes, runtimeSize };
}

describe("virt board boot layout", () => {
  it("uses the QEMU addresses and describes the default RAM and guest clock", () => {
    const board = createVirtBoard();
    board.load(bootImages());
    const { nodes } = readDtbFromRam(board);
    const reg = (path: string) => cells(nodes.get(path)!.properties.get("reg")!.bytes);
    expect(reg("/memory@80000000")).toEqual([ramBase, 128 * 1024 * 1024]);
    expect(reg("/soc/clint@2000000")).toEqual([0x0200_0000, 0x10000]);
    expect(reg("/soc/interrupt-controller@c000000")).toEqual([0x0c00_0000, 0x202000]);
    expect(reg("/soc/serial@10000000")).toEqual([0x1000_0000, 8]);
    expect(cells(nodes.get("/cpus")!.properties.get("timebase-frequency")!.bytes)).toEqual([
      10_000_000,
    ]);
    expect(cells(nodes.get("/soc/serial@10000000")!.properties.get("interrupts")!.bytes)).toEqual([
      10,
    ]);
    expect(board.readWord(ramBase + 128 * 1024 * 1024 - 4)).toBe(0);
    expect(board.readWord(ramBase + 128 * 1024 * 1024)).toBeUndefined();
  });

  it("places every payload after the aligned kernel's runtime end and writes the boot ABI", () => {
    const board = createVirtBoard({ ramSize });
    const kernelSize = 0x2001;
    const kernel = linuxImage(BigInt(kernelSize));
    const initramfs = Uint8Array.of(1, 2, 3, 4, 5);
    board.load({ ...bootImages(), kernel, initramfs, bootargs: "console=ttyS0 earlycon" });

    const { address, nodes, size } = readDtbFromRam(board);
    const chosen = nodes.get("/chosen")!.properties;
    const memory = nodes.get("/memory@80000000")!.properties;
    expect(cells(memory.get("reg")!.bytes)).toEqual([ramBase, ramSize]);
    expect(strings(chosen.get("bootargs")!.bytes)).toEqual(["console=ttyS0 earlycon"]);
    const [initrdStart] = cells(chosen.get("linux,initrd-start")!.bytes);
    const [initrdEnd] = cells(chosen.get("linux,initrd-end")!.bytes);
    expect(initrdStart).toBe(kernelBase + 0x3000);
    expect(initrdEnd).toBe(initrdStart! + initramfs.length);
    expect(board.readWord(initrdStart!)).toBe(0x0403_0201);
    expect(board.readWord(initrdStart! + 4)).toBe(5);

    expect(board.hart.pc).toBe(ramBase);
    expect(board.hart.x[10]).toBe(0);
    expect(address % 8).toBe(0);
    expect(address).toBeGreaterThanOrEqual(initrdEnd!);
    const info = board.hart.x[12]! >>> 0;
    expect(info % 8).toBe(0);
    expect(info).toBeGreaterThanOrEqual(address + size + dtbMargin);
    expect(info).toBeLessThan(address + size + dtbMargin + 8);
    expect(board.readWord(info - 4)).toBe(0);
    expect(Array.from({ length: 6 }, (_, index) => board.readWord(info + 4 * index))).toEqual([
      0x4942_534f,
      2,
      kernelBase,
      1,
      0,
      0,
    ]);
    expect(kernelBase % (4 * 1024 * 1024)).toBe(0);
    expect(board.readWord(kernelBase + 16)).toBe(kernelSize);
    expect(board.readWord(kernelBase + 0x2000)).toBe(0);
  });

  it("loads by physical address, zero-fills ELF BSS and translates the ELF entry for M-mode", () => {
    const board = createVirtBoard({ ramSize });
    board.load({ ...bootImages(), firmware: elfFirmware() });
    expect(board.hart.pc).toBe(ramBase + 4);
    expect(board.readWord(ramBase + 0x20)).toBe(0x1234_5678);
    expect(board.readWord(ramBase + 0x24)).toBe(0);
    expect(board.readWord(ramBase + 0x28)).toBe(0);
    expect(board.run(1)).toEqual({ kind: "budget" });
    expect(board.hart.x[1]).toBe(0x4014_1101);
  });

  it.each([
    [0, 0],
    [0x9000_0000, 0x1000_0000],
  ] as const)(
    "rebases ET_DYN linked at %i and translates its virtual entry",
    (linkedBase, virtualBase) => {
      const board = createVirtBoard({ ramSize });
      const firmware = elfFirmware({ dynamic: true, linkedBase, virtualBase, entry: virtualBase });
      board.load({ ...bootImages(), firmware });
      expect(board.hart.pc).toBe(ramBase);
      expect(board.readWord(ramBase + 0x20)).toBe(0x1234_5678);
      expect(board.readWord(ramBase + 0x28)).toBe(0);
      expect(board.run(2)).toEqual({ kind: "budget" });
      expect(board.hart.x[1]).toBe(0x4014_1101);
    },
  );

  it("ignores a zero-size ELF PT_LOAD outside RAM", () => {
    const board = createVirtBoard({ ramSize });
    board.load({ ...bootImages(), firmware: elfFirmware({ dataAddress: 0, dataSize: 0 }) });
    expect(board.hart.pc).toBe(ramBase + 4);
  });

  it("accepts firmware occupying its entire 4 MiB reserve", () => {
    const board = createVirtBoard({ ramSize });
    const raw = new Uint8Array(firmwareLimit);
    raw[raw.length - 1] = 0xab;
    const images = bootImages();
    board.load({ ...images, firmware: { format: "raw", bytes: raw, runtimeSize: firmwareLimit } });
    expect(board.readWord(kernelBase - 4)).toBe(0xab00_0000);
    board.load({
      ...images,
      firmware: elfFirmware({ dataSize: firmwareLimit - 0x20, runtimeSize: firmwareLimit }),
    });
    expect(board.readWord(kernelBase - 4)).toBe(0);
    expect(board.readWord(kernelBase + 16)).toBe(0x1000);
  });

  it("counts DTB growth against the end of RAM and accepts an exact fit", () => {
    const images = bootImages();
    const reference = createVirtBoard({ ramSize });
    reference.load(images);
    const { address, size } = readDtbFromRam(reference);
    const finalEnd = (reference.hart.x[12]! >>> 0) + 24;
    const blobOnlyRamSize = address + size - ramBase;
    expect(() => createVirtBoard({ ramSize: blobOnlyRamSize }).load(images)).toThrow(
      "DTB and growth margin does not fit in RAM",
    );
    expect(() => createVirtBoard({ ramSize: finalEnd - ramBase - 1 }).load(images)).toThrow(
      "fw_dynamic_info does not fit in RAM",
    );
    const exact = createVirtBoard({ ramSize: finalEnd - ramBase });
    exact.load(images);
    expect(exact.readWord(finalEnd - 4)).toBe(0);
    const custom = createVirtBoard({ ramSize, dtbGrowthMargin: 32 * 1024 });
    custom.load(images);
    expect(custom.hart.x[12]! >>> 0).toBe(finalEnd - 24 + dtbMargin);
  });

  it("keeps the DTB and its growth margin in the same RV32 Linux early mapping", () => {
    // The initial DTB fits in the preceding 4 MiB window, but its growth margin would cross it.
    const kernel = linuxImage(0x3f_f000n);
    const images = { ...bootImages(), kernel };
    const board = createVirtBoard({ ramSize: 12 * 1024 * 1024 });
    board.load(images);
    const { address, size } = readDtbFromRam(board);
    expect(size).toBeLessThan(0x1000);
    expect(address).toBe(0x8080_0000);
    expect(() => createVirtBoard({ ramSize }).load(images)).toThrow(
      "DTB and growth margin does not fit in RAM",
    );
    expect(() => createVirtBoard({ ramSize, dtbGrowthMargin: firmwareLimit }).load(images)).toThrow(
      "DTB and growth margin exceed the Linux early mapping",
    );
  });

  it("restores the original copied boot images after callers change their inputs", () => {
    const images = { ...bootImages(), initramfs: Uint8Array.of(1, 2, 3, 4) };
    const board = createVirtBoard({ ramSize });
    board.load(images);
    images.firmware.bytes.fill(0);
    images.kernel.fill(0);
    images.initramfs.fill(0);
    board.reset();
    expect(board.readWord(ramBase)).toBe(0x0000_006f);
    expect(board.readWord(kernelBase + 16)).toBe(0x1000);
    expect(board.readWord(kernelBase + 0x1000)).toBe(0x0403_0201);
  });
});

describe("virt board load validation", () => {
  it.each(["raw", "elf"] as const)(
    "requires a valid %s firmware footprint at runtime",
    (format) => {
      const board = createVirtBoard({ ramSize });
      const images = bootImages();
      const firmware = format === "raw" ? { ...images.firmware } : elfFirmware();
      expect(() =>
        board.load({ ...images, firmware: { ...firmware, runtimeSize: firmwareLimit + 1 } }),
      ).toThrow("Firmware runtime footprint must fit below the kernel");
      Reflect.deleteProperty(firmware, "runtimeSize");
      expect(() => board.load({ ...images, firmware })).toThrow(
        "Firmware runtime footprint must fit below the kernel",
      );
    },
  );

  it("rejects a firmware file crossing the kernel address in either format", () => {
    const board = createVirtBoard({ ramSize });
    const images = bootImages();
    for (const format of ["raw", "elf"] as const) {
      const bytes = new Uint8Array(firmwareLimit + 1);
      bytes.set(format === "elf" ? elfFirmware().bytes : images.firmware.bytes);
      expect(() =>
        board.load({ ...images, firmware: { format, bytes, runtimeSize: firmwareLimit } }),
      ).toThrow("Firmware file must fit below the kernel");
    }
  });

  it.each([
    [{ linkedBase: 0 }, "Fixed-address firmware ELF must start at RAM base"],
    [{ dynamic: true, dataAddress: 0x40 }, "segment exceeds its runtime footprint"],
    [{ dynamic: true, entry: 0x1000 }, "entry must be aligned in executable file bytes"],
    [{ dataAddress: ramBase + 4 }, "segments overlap"],
    [{ dataAddress: kernelBase }, "segment exceeds its runtime footprint"],
    [{ dataAddress: ramBase + 0x3c }, "segment exceeds its runtime footprint"],
    [{ entry: 0x1002 }, "entry must be aligned"],
    [{ entry: 0x2000 }, "entry must be aligned in executable file bytes"],
  ] as const)("rejects invalid ELF placement %j", (options, message) => {
    const board = createVirtBoard({ ramSize });
    expect(() => board.load({ ...bootImages(), firmware: elfFirmware(options) })).toThrow(message);
  });

  it("rejects a raw file larger than its claimed footprint", () => {
    const images = bootImages();
    expect(() =>
      createVirtBoard({ ramSize }).load({
        ...images,
        firmware: { ...images.firmware, runtimeSize: 3 },
      }),
    ).toThrow("Raw firmware must have an entry instruction and fit its footprint");
  });

  it.each([undefined, 24, 32, 56])("rejects an invalid Linux header at field %s", (field) => {
    const board = createVirtBoard({ ramSize });
    const kernel = linuxImage();
    if (field !== undefined) new DataView(kernel.buffer).setUint32(field, 1, true);
    expect(() =>
      board.load({
        ...bootImages(),
        kernel: field === undefined ? kernel.subarray(0, 63) : kernel,
      }),
    ).toThrow("Expected a little-endian RISC-V Linux Image header");
  });

  it.each([0n, 63n, 0x1_0000_0000n])("rejects an invalid or oversized image_size %s", (size) => {
    const board = createVirtBoard({ ramSize });
    expect(() => board.load({ ...bootImages(), kernel: linuxImage(size) })).toThrow(/image_size/);
  });

  it("rejects an initramfs that does not fit above the kernel", () => {
    const board = createVirtBoard({ ramSize: firmwareLimit + 0x2000 });
    expect(() => board.load({ ...bootImages(), initramfs: new Uint8Array(0x1001) })).toThrow(
      "Initramfs does not fit in RAM",
    );
  });
});
