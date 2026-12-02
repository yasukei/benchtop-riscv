import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

const directory = resolve(import.meta.dirname, "../fixtures/linux-rv32");
const read = (name: string) => readFileSync(resolve(directory, name));
const firmware = "fw_dynamic.bin.gz";
const images = [firmware, "Image.gz", "rootfs.cpio.gz"];
const footprint = "firmware-footprint.json";
const source = "corresponding-source.json";
const mebibyte = 1024 * 1024;

describe("committed RV32 Linux fixtures", () => {
  it("matches the stored bytes to the checksum manifest", () => {
    const manifest = read("SHA256SUMS").toString("utf8").trimEnd().split("\n");
    expect(manifest).toEqual(
      [...images, footprint].map(
        (name) => `${createHash("sha256").update(read(name)).digest("hex")}  ${name}`,
      ),
    );
    const bytes = [...images, footprint, "SHA256SUMS"].reduce(
      (total, name) => total + read(name).byteLength,
      0,
    );
    expect(bytes).toBeLessThanOrEqual(16 * mebibyte);
  });

  it.each(images)("stores %s as deterministic gzip", (name) => {
    const image = read(name);
    expect([...image.subarray(0, 8)]).toEqual([0x1f, 0x8b, 8, 0, 0, 0, 0, 0]);
    expect(image[9]).toBe(3); // Unix, from the pinned Linux container.
    expect(gunzipSync(image).byteLength).toBeGreaterThan(0);
  });

  it("records the single-hart firmware allocation below the kernel", () => {
    const layout = JSON.parse(read(footprint).toString("utf8"));
    expect(layout.hartCount).toBe(1);
    for (const bytes of [layout.firmwareBytes, layout.stackBytes, layout.heapBytes]) {
      expect(Number.isSafeInteger(bytes)).toBe(true);
      expect(bytes).toBeGreaterThan(0);
    }
    expect(layout.runtimeSize).toBe(layout.firmwareBytes + layout.stackBytes + layout.heapBytes);
    expect(layout.runtimeSize).toBeGreaterThanOrEqual(gunzipSync(read(firmware)).byteLength);
    expect(layout.runtimeSize).toBeLessThanOrEqual(4 * mebibyte);
  });

  it("pins a versioned corresponding source release asset without downloading it", () => {
    const archive = JSON.parse(read(source).toString("utf8"));
    const version = "(linux-rv32-[0-9]+\\.[0-9]+\\.[0-9]+-[0-9]+)";
    expect(archive.url).toMatch(
      new RegExp(
        `^https://github\\.com/yasukei/benchtop-riscv-guest-sources/releases/download/${version}/\\1-corr-src\\.tar\\.gz$`,
      ),
    );
    expect(archive.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isSafeInteger(archive.sizeBytes)).toBe(true);
    expect(archive.sizeBytes).toBeGreaterThan(0);
    expect(archive.sizeBytes).toBeLessThanOrEqual(250 * mebibyte);
  });

  it("records each omitted build-tool download in both source guides", () => {
    const scripts = resolve(import.meta.dirname, "../../scripts/linux-rv32");
    const pins = readFileSync(resolve(scripts, "host-sources.sha256"), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => {
        expect(line).toMatch(/^[0-9a-f]{64} {2}[^\s]+$/);
        return `https://sources.buildroot.net/${line.slice(66)}`;
      });
    const guides = [
      read("README.md").toString("utf8"),
      readFileSync(resolve(scripts, "SOURCE-README.md"), "utf8"),
    ];
    for (const guide of guides) {
      expect(guide.match(/https:\/\/sources\.buildroot\.net\/[^) ]+/g)).toEqual(pins);
    }
  });
});
