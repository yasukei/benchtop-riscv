import type { VirtBootImages } from "./virt-board.js";

export function bootImages(words: readonly number[] = [0x0000_006f]): VirtBootImages {
  const firmware = new Uint8Array(words.length * 4);
  const code = new DataView(firmware.buffer);
  words.forEach((word, index) => code.setUint32(index * 4, word, true));
  return {
    firmware: { format: "raw", bytes: firmware, runtimeSize: firmware.length },
    kernel: linuxImage(),
    bootargs: "console=ttyS0",
  };
}

export function linuxImage(imageSize = 0x1000n): Uint8Array {
  const bytes = new Uint8Array(64);
  const header = new DataView(bytes.buffer);
  header.setBigUint64(8, 0x40_0000n, true);
  header.setBigUint64(16, imageSize, true);
  header.setUint32(32, 2, true);
  header.setBigUint64(48, 0x56_4353_4952n, true);
  header.setUint32(56, 0x0543_5352, true);
  return bytes;
}
