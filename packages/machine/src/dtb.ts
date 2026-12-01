const fdtMagic = 0xd00dfeed;
const fdtBeginNode = 1;
const fdtEndNode = 2;
const fdtProp = 3;
const fdtEnd = 9;
const headerSize = 40;
const reservationSize = 16; // One terminating pair of 64-bit zeroes.

function appendCell(bytes: number[], value: number): void {
  bytes.push(value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function appendString(bytes: number[], value: string): void {
  if (value.includes("\0")) throw new RangeError("FDT strings cannot contain NUL");

  // Encode UTF-8 without a host API. Replace unpaired UTF-16 surrogates with U+FFFD.
  for (const char of value) {
    const point = char.codePointAt(0)!;
    const code = point >= 0xd800 && point <= 0xdfff ? 0xfffd : point;
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >>> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >>> 12), 0x80 | ((code >>> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >>> 18),
        0x80 | ((code >>> 12) & 0x3f),
        0x80 | ((code >>> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  bytes.push(0);
}

function padToCell(bytes: number[]): void {
  while (bytes.length % 4 !== 0) bytes.push(0);
}

export class FdtNode {
  readonly properties = new Map<string, number[]>();
  readonly children: FdtNode[] = [];

  constructor(readonly name = "") {}

  child(name: string): FdtNode {
    const child = new FdtNode(name);
    this.children.push(child);
    return child;
  }

  strings(name: string, value: string, ...additionalValues: string[]): this {
    const bytes: number[] = [];
    appendString(bytes, value);
    for (const additionalValue of additionalValues) appendString(bytes, additionalValue);
    this.properties.set(name, bytes);
    return this;
  }

  cells(name: string, ...values: number[]): this {
    const bytes: number[] = [];
    for (const value of values) {
      if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
        throw new RangeError(`FDT property "${name}" requires unsigned 32-bit cells`);
      }
      appendCell(bytes, value);
    }
    this.properties.set(name, bytes);
    return this;
  }

  reg(address: number, size: number): this {
    return this.cells("reg", address, size);
  }

  phandle(id: number): this {
    return this.cells("phandle", id);
  }

  flag(name: string): this {
    this.properties.set(name, []);
    return this;
  }
}

/** Serialize an FDT version 17 blob with an empty memory reservation block. */
export function serializeDtb(root: FdtNode): Uint8Array {
  const structure: number[] = [];
  const strings: number[] = [];
  const nameOffsets = new Map<string, number>();

  function writeNode(node: FdtNode): void {
    appendCell(structure, fdtBeginNode);
    appendString(structure, node.name);
    padToCell(structure);

    for (const [name, value] of node.properties) {
      let nameOffset = nameOffsets.get(name);
      if (nameOffset === undefined) {
        nameOffset = strings.length;
        appendString(strings, name);
        nameOffsets.set(name, nameOffset);
      }
      appendCell(structure, fdtProp);
      appendCell(structure, value.length);
      appendCell(structure, nameOffset);
      for (const byte of value) structure.push(byte);
      padToCell(structure);
    }

    for (const child of node.children) writeNode(child);
    appendCell(structure, fdtEndNode);
  }

  writeNode(root);
  appendCell(structure, fdtEnd);

  const structureOffset = headerSize + reservationSize;
  const stringsOffset = structureOffset + structure.length;
  const blob = new Uint8Array(stringsOffset + strings.length);
  const header = new DataView(blob.buffer);
  const fields = [
    fdtMagic,
    blob.length, // totalsize
    structureOffset, // off_dt_struct
    stringsOffset, // off_dt_strings
    headerSize, // off_mem_rsvmap
    17, // version
    16, // last_comp_version
    0, // boot_cpuid_phys (hart 0)
    strings.length, // size_dt_strings
    structure.length, // size_dt_struct
  ];
  for (const [index, value] of fields.entries()) header.setUint32(index * 4, value);
  blob.set(structure, structureOffset);
  blob.set(strings, stringsOffset);
  return blob;
}
