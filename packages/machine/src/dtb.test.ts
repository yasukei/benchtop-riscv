import { assert, describe, expect, it } from "vitest";
import { FdtNode, serializeDtb } from "./dtb.js";
import { createVirtDtb } from "./virt-dtb.js";
import type { VirtDtbDescription } from "./virt-dtb.js";

function decodeUtf8(bytes: Uint8Array): string {
  const escaped = Array.from(bytes, (byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
  return decodeURIComponent(escaped);
}

interface Property {
  nameOffset: number;
  bytes: Uint8Array;
}

interface Node {
  name: string;
  properties: Map<string, Property>;
  children: Node[];
}

function readDtb(blob: Uint8Array) {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const structureOffset = view.getUint32(8);
  const stringsOffset = view.getUint32(12);
  const structureEnd = structureOffset + view.getUint32(36);
  const strings = blob.subarray(stringsOffset, stringsOffset + view.getUint32(32));
  const nodes = new Map<string, Node>();
  let cursor = structureOffset;

  function readCell() {
    assert(cursor % 4 === 0 && cursor + 4 <= structureEnd);
    const cell = view.getUint32(cursor);
    cursor += 4;
    return cell;
  }

  function readString(bytes: Uint8Array, start: number) {
    const end = bytes.indexOf(0, start);
    assert(end >= 0);
    return { text: decodeUtf8(bytes.subarray(start, end)), next: end + 1 };
  }

  function alignCursor() {
    while (cursor % 4 !== 0) assert.strictEqual(blob[cursor++], 0);
  }

  function readNode(parentPath: string): Node {
    const { text: name, next } = readString(blob.subarray(0, structureEnd), cursor);
    cursor = next;
    alignCursor();

    const path = `${parentPath}/${name}`;
    const node: Node = { name, properties: new Map(), children: [] };
    nodes.set(path, node);
    const childParent = path === "/" ? "" : path;
    for (let token = readCell(); token !== 2; token = readCell()) {
      if (token === 1) {
        node.children.push(readNode(childParent));
        continue;
      }
      assert.strictEqual(token, 3);
      assert.strictEqual(node.children.length, 0);
      const length = readCell();
      const nameOffset = readCell();
      const { text: property } = readString(strings, nameOffset);
      assert(cursor + length <= structureEnd);
      node.properties.set(property, { nameOffset, bytes: blob.subarray(cursor, cursor + length) });
      cursor += length;
      alignCursor();
    }
    return node;
  }

  assert.strictEqual(readCell(), 1);
  const root = readNode("");
  assert.strictEqual(readCell(), 9);
  assert.strictEqual(cursor, structureEnd);
  return { root, nodes, strings };
}

function cells(bytes: Uint8Array): number[] {
  assert.strictEqual(bytes.length % 4, 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.length / 4 }, (_, index) => view.getUint32(index * 4));
}

function strings(bytes: Uint8Array): string[] {
  assert.strictEqual(bytes.at(-1), 0);
  return decodeUtf8(bytes.subarray(0, -1)).split("\0");
}

const stringProperties = new Set([
  "bootargs",
  "compatible",
  "device_type",
  "mmu-type",
  "model",
  "riscv,isa",
  "status",
  "stdout-path",
]);

function dumpDts(root: Node): string {
  function dumpNode(node: Node, indent: string): string[] {
    const lines = [`${indent}${node.name || "/"} {`];
    for (const [name, { bytes }] of node.properties) {
      if (bytes.length === 0) {
        lines.push(`${indent}  ${name};`);
        continue;
      }
      const value = stringProperties.has(name)
        ? strings(bytes)
            .map((value) => JSON.stringify(value))
            .join(", ")
        : `<${cells(bytes)
            .map((cell) => `0x${cell.toString(16)}`)
            .join(" ")}>`;
      lines.push(`${indent}  ${name} = ${value};`);
    }
    for (const child of node.children) lines.push(...dumpNode(child, `${indent}  `));
    lines.push(`${indent}};`);
    return lines;
  }

  return ["/dts-v1/;", "", ...dumpNode(root, ""), ""].join("\n");
}

const virt: VirtDtbDescription = {
  ram: { base: 0x8000_0000, size: 128 * 1024 * 1024 },
  isa: "rv32ima_zicsr_zifencei",
  virtualAttemptsPerSecond: 100_000_000n,
  attemptsPerTick: 10n,
  clint: { base: 0x0200_0000, size: 0x1_0000 },
  plic: { base: 0x0c00_0000, size: 0x20_2000, sourceCount: 95 },
  uart: { base: 0x1000_0000, size: 8, clockFrequency: 3_686_400, interruptSource: 10 },
  bootargs: "console=ttyS0",
  initramfs: { start: 0x8300_0000, end: 0x8320_0000 },
};

describe("serializeDtb", () => {
  it("writes the v17 header, aligned blocks, and an empty reservation map", () => {
    const blob = serializeDtb(new FdtNode().strings("model", "a"));
    const view = new DataView(blob.buffer);
    const [
      magic,
      totalSize,
      structureOffset,
      stringsOffset,
      reservationOffset,
      version,
      lastCompatibleVersion,
      bootHart,
      stringsSize,
      structureSize,
    ] = cells(blob.subarray(0, 40));

    expect(magic).toBe(0xd00dfeed);
    expect(totalSize).toBe(blob.length);
    expect(version).toBe(17);
    expect(lastCompatibleVersion).toBe(16);
    expect(bootHart).toBe(0);
    expect(reservationOffset).toBe(40);
    expect(reservationOffset! % 8).toBe(0);
    expect(view.getBigUint64(reservationOffset!)).toBe(0n);
    expect(view.getBigUint64(reservationOffset! + 8)).toBe(0n);
    expect(structureOffset).toBe(reservationOffset! + 16);
    expect(structureOffset! % 4).toBe(0);
    expect(structureSize).toBe(32);
    expect(stringsOffset).toBe(structureOffset! + structureSize!);
    expect(stringsSize).toBe(6);
    expect(totalSize).toBe(stringsOffset! + stringsSize!);
    expect(strings(readDtb(blob).strings)).toEqual(["model"]);
  });

  it("decodes nested properties and reuses name offsets across nodes", () => {
    const root = new FdtNode().strings("compatible", "example,board");
    root
      .child("bus")
      .child("device@1234")
      .strings("compatible", "example,device", "example,fallback")
      .strings("label", "cafés ・ 🗺\ud800")
      .reg(0x1234, 0x100)
      .flag("enabled");

    const tree = readDtb(serializeDtb(root));
    const device = tree.nodes.get("/bus/device@1234")!.properties;
    expect(strings(device.get("compatible")!.bytes)).toEqual([
      "example,device",
      "example,fallback",
    ]);
    expect(strings(device.get("label")!.bytes)).toEqual(["cafés ・ 🗺\ufffd"]);
    expect(cells(device.get("reg")!.bytes)).toEqual([0x1234, 0x100]);
    expect(device.get("enabled")!.bytes).toHaveLength(0);
    expect(device.get("compatible")!.nameOffset).toBe(
      tree.root.properties.get("compatible")!.nameOffset,
    );
    expect(strings(tree.strings)).toEqual(["compatible", "label", "reg", "enabled"]);
  });

  it("rejects cells that cannot be represented and embedded NUL in strings", () => {
    const root = new FdtNode();
    for (const value of [-1, 0x1_0000_0000, 1.5, NaN]) {
      expect(() => root.cells("value", value)).toThrow(RangeError);
    }
    expect(() => root.strings("value", "embedded\0NUL")).toThrow(RangeError);
  });
});

describe("createVirtDtb", () => {
  it("matches the committed DTS dump", async () => {
    const { root } = readDtb(createVirtDtb(virt));
    await expect(dumpDts(root)).toMatchFileSnapshot("./virt.dts");
  });

  it("links CLINT and PLIC contexts to hart 0 and the UART to PLIC source 10", () => {
    const { nodes } = readDtb(createVirtDtb(virt));
    const cpu = nodes.get("/cpus/cpu@0/interrupt-controller")!.properties;
    const clint = nodes.get("/soc/clint@2000000")!.properties;
    const plic = nodes.get("/soc/interrupt-controller@c000000")!.properties;
    const uart = nodes.get("/soc/serial@10000000")!.properties;
    const [cpuPhandle] = cells(cpu.get("phandle")!.bytes);
    const [plicPhandle] = cells(plic.get("phandle")!.bytes);
    expect(cpuPhandle).toBeGreaterThan(0);
    expect(plicPhandle).toBeGreaterThan(0);
    expect(cpuPhandle).not.toBe(plicPhandle);
    expect(cells(clint.get("interrupts-extended")!.bytes)).toEqual([cpuPhandle, 3, cpuPhandle, 7]);
    expect(cells(plic.get("interrupts-extended")!.bytes)).toEqual([cpuPhandle, 11, cpuPhandle, 9]);
    expect(cells(plic.get("riscv,ndev")!.bytes)).toEqual([virt.plic.sourceCount]);
    expect(cells(uart.get("interrupt-parent")!.bytes)).toEqual([plicPhandle]);
    expect(cells(uart.get("interrupts")!.bytes)).toEqual([10]);
  });

  it("takes the map, clock ratio, ISA and interrupt wiring from the description", () => {
    const { nodes } = readDtb(
      createVirtDtb({
        ...virt,
        attemptsPerTick: 20n,
        isa: "rv32im_zicsr",
        ram: { base: 0x9000_0000, size: 0x400_0000 },
        plic: { ...virt.plic, sourceCount: 47 },
        uart: { ...virt.uart, base: 0x1100_0000, interruptSource: 12 },
        bootargs: "",
        initramfs: undefined,
      }),
    );
    const cpus = nodes.get("/cpus")!.properties;
    const cpu = nodes.get("/cpus/cpu@0")!.properties;
    const ram = nodes.get("/memory@90000000")!.properties;
    const plic = nodes.get("/soc/interrupt-controller@c000000")!.properties;
    const uart = nodes.get("/soc/serial@11000000")!.properties;
    const chosen = nodes.get("/chosen")!.properties;
    expect(cells(cpus.get("timebase-frequency")!.bytes)).toEqual([5_000_000]);
    expect(strings(cpu.get("riscv,isa")!.bytes)).toEqual(["rv32im_zicsr"]);
    expect(cells(ram.get("reg")!.bytes)).toEqual([0x9000_0000, 0x400_0000]);
    expect(cells(plic.get("riscv,ndev")!.bytes)).toEqual([47]);
    expect(cells(uart.get("interrupts")!.bytes)).toEqual([12]);
    expect(strings(chosen.get("stdout-path")!.bytes)).toEqual(["/soc/serial@11000000"]);
    expect(strings(chosen.get("bootargs")!.bytes)).toEqual([""]);
    expect(chosen.has("linux,initrd-start")).toBe(false);
    expect(chosen.has("linux,initrd-end")).toBe(false);
  });

  it("rejects a clock ratio that cannot describe a positive timebase", () => {
    expect(() => createVirtDtb({ ...virt, attemptsPerTick: 0n })).toThrow(RangeError);
    expect(() => createVirtDtb({ ...virt, virtualAttemptsPerSecond: 1n })).toThrow(RangeError);
  });
});
