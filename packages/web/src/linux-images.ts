import type { UiToMachineMessage } from "@benchtop-riscv/core";

const firmwareFile = "fw_dynamic.bin.gz";
const kernelFile = "Image.gz";
const initramfsFile = "rootfs.cpio.gz";
const footprintFile = "firmware-footprint.json";
export const linuxImageFiles = [firmwareFile, kernelFile, initramfsFile, footprintFile] as const;
export const linuxSymbolFiles = ["vmlinux.sym.gz", "fw_dynamic.sym.gz"] as const;

export type LinuxBoot = Omit<Extract<UiToMachineMessage, { type: "boot" }>, "requestId">;

/** Fetch the stored gzip bytes as files, independent of HTTP content encoding. */
export async function fetchLinuxImages(directory: string, signal: AbortSignal): Promise<LinuxBoot> {
  async function fetchFile(name: string): Promise<Response> {
    const response = await fetch(directory + name, { signal });
    if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
    return response;
  }

  async function decompress(name: string): Promise<ArrayBuffer> {
    const { body } = await fetchFile(name);
    if (!body) throw new Error(`${name}: Empty response`);
    try {
      return await new Response(body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    } catch (error) {
      throw new Error(`${name}: Cannot decompress image`, { cause: error });
    }
  }

  async function readRuntimeSize(): Promise<number> {
    const response = await fetchFile(footprintFile);
    const layout: unknown = await response.json().catch(() => {
      throw new Error(`${footprintFile}: Invalid JSON`);
    });
    if (
      typeof layout !== "object" ||
      layout === null ||
      !("hartCount" in layout) ||
      layout.hartCount !== 1 ||
      !("runtimeSize" in layout) ||
      typeof layout.runtimeSize !== "number" ||
      !Number.isSafeInteger(layout.runtimeSize) ||
      layout.runtimeSize <= 0
    ) {
      throw new Error(`${footprintFile}: Expected a positive runtimeSize for one hart`);
    }
    return layout.runtimeSize;
  }

  const [image, kernel, initramfs, runtimeSize] = await Promise.all([
    decompress(firmwareFile),
    decompress(kernelFile),
    decompress(initramfsFile),
    readRuntimeSize(),
  ]);
  return {
    type: "boot",
    firmware: { format: "raw", image, runtimeSize },
    kernel,
    initramfs,
    bootargs: "console=ttyS0,115200",
  };
}
