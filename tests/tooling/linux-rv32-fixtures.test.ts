import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseGuestSymbols } from "../../packages/web/src/observation/guest-symbols.js";

const directory = resolve(import.meta.dirname, "../fixtures/linux-rv32");
const read = (name: string) => readFileSync(resolve(directory, name));
const firmware = "fw_dynamic.bin.gz";
const images = [firmware, "Image.gz", "rootfs.cpio.gz"];
const symbols = ["vmlinux.sym.gz", "fw_dynamic.sym.gz"];
const footprint = "firmware-footprint.json";
const guestFiles = [...images, footprint, ...symbols];
const source = "corresponding-source.json";
const mebibyte = 1024 * 1024;

describe("committed RV32 Linux fixtures", () => {
  it("matches the stored bytes to the checksum manifest", () => {
    const manifest = read("SHA256SUMS").toString("utf8").trimEnd().split("\n");
    expect(manifest).toEqual(
      guestFiles.map((name) => `${createHash("sha256").update(read(name)).digest("hex")}  ${name}`),
    );
    const bytes = [...guestFiles, "SHA256SUMS"].reduce(
      (total, name) => total + read(name).byteLength,
      0,
    );
    expect(bytes).toBeLessThanOrEqual(16 * mebibyte);
  });

  it.each([...images, ...symbols])("stores %s as deterministic gzip", (name) => {
    const image = read(name);
    expect([...image.subarray(0, 8)]).toEqual([0x1f, 0x8b, 8, 0, 0, 0, 0, 0]);
    expect(image[9]).toBe(3); // Unix, from the pinned Linux container.
    expect(gunzipSync(image).byteLength).toBeGreaterThan(0);
  });

  it("resolves the pinned kernel entry and start_kernel by name and linked address", () => {
    const table = parseGuestSymbols(gunzipSync(read("vmlinux.sym.gz")).toString("utf8"));
    // Sv32 links this kernel at PAGE_OFFSET. The Image boots at 0x8040_0000 before the MMU.
    const entryAddress = 0xc000_0000;
    expect(table.findByName("_start")?.address).toBe(entryAddress);
    expect(table.lookup(entryAddress)).toMatchObject({ symbol: { name: "_start" }, offset: 0 });

    const startKernel = table.findByName("start_kernel");
    const startKernelAddress = 0xc040_0bb8;
    expect(startKernel?.address).toBe(startKernelAddress);
    expect(table.lookup(startKernelAddress)).toEqual({ symbol: startKernel, offset: 0 });
    expect(table.lookup(startKernelAddress + 4)).toEqual({ symbol: startKernel, offset: 4 });

    // The canonical sized symbol at this address is the first same-size alias.
    const strcmp = table.findByName("__pi_strcmp");
    expect(strcmp).toMatchObject({ address: 0xc02d_9af0, size: 0xa0 });
    const strcmpLabel = table.findByName("strcmp_zbb");
    expect(strcmpLabel).toMatchObject({ address: 0xc02d_9b1c, size: 0 });
    expect(table.lookup(strcmpLabel!.address)).toEqual({ symbol: strcmp, offset: 0x2c });
  });

  it("resolves the pinned OpenSBI entry, functions and trap handler from the virt load base", () => {
    const table = parseGuestSymbols(gunzipSync(read("fw_dynamic.sym.gz")).toString("utf8"));
    const loadBias = 0x8000_0000; // Raw firmware load base minus the zero link base.
    const entry = table.findByName("_fw_start");
    expect(entry?.address).toBe(0);
    expect(table.lookup(0x8000_0000 - loadBias)).toEqual({ symbol: entry, offset: 0 });

    const init = table.findByName("sbi_init");
    expect(init).toBeDefined();
    const runtimeAddress = loadBias + init!.address + 4;
    expect(table.lookup(runtimeAddress - loadBias)).toEqual({ symbol: init, offset: 4 });

    const trap = table.findByName("_trap_handler");
    expect(trap).toMatchObject({ address: 0x408, size: 0 });
    expect(table.lookup(0x8000_040c - loadBias)).toEqual({ symbol: trap, offset: 4 });
    expect(table.lookup(0x8000_0594 - loadBias)).toEqual({ symbol: trap, offset: 0x18c });
    expect(table.lookup(0x8000_0598 - loadBias)).toMatchObject({
      symbol: { name: "_trap_handler_hyp" },
      offset: 0,
    });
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
