import { assert } from "vitest";

function decodeUtf8(bytes: Uint8Array): string {
  const escaped = Array.from(bytes, (byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
  return decodeURIComponent(escaped);
}

interface Property {
  nameOffset: number;
  bytes: Uint8Array;
}

export interface DtbNode {
  name: string;
  properties: Map<string, Property>;
  children: DtbNode[];
}

export function readDtb(blob: Uint8Array) {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const structureOffset = view.getUint32(8);
  const stringsOffset = view.getUint32(12);
  const structureEnd = structureOffset + view.getUint32(36);
  const strings = blob.subarray(stringsOffset, stringsOffset + view.getUint32(32));
  const nodes = new Map<string, DtbNode>();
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

  function readNode(parentPath: string): DtbNode {
    const { text: name, next } = readString(blob.subarray(0, structureEnd), cursor);
    cursor = next;
    alignCursor();

    const path = `${parentPath}/${name}`;
    const node: DtbNode = { name, properties: new Map(), children: [] };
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

export function cells(bytes: Uint8Array): number[] {
  assert.strictEqual(bytes.length % 4, 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.length / 4 }, (_, index) => view.getUint32(index * 4));
}

export function strings(bytes: Uint8Array): string[] {
  assert.strictEqual(bytes.at(-1), 0);
  return decodeUtf8(bytes.subarray(0, -1)).split("\0");
}
