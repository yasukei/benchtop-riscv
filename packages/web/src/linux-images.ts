import type { UiToMachineMessage } from "@benchtop-riscv/core";
import { parseGuestSymbols } from "./observation/guest-symbols.js";
import type { ProfileSymbols } from "./observation/kernel-profile.js";

const firmwareFile = "fw_dynamic.bin.gz";
const kernelFile = "Image.gz";
const initramfsFile = "rootfs.cpio.gz";
const footprintFile = "firmware-footprint.json";
export const linuxImageFiles = [firmwareFile, kernelFile, initramfsFile, footprintFile] as const;
export const linuxSymbolFiles = ["vmlinux.sym.gz", "fw_dynamic.sym.gz"] as const;

export type LinuxBoot = Omit<Extract<UiToMachineMessage, { type: "boot" }>, "requestId">;

async function fetchFile(directory: string, name: string, signal: AbortSignal): Promise<Response> {
  const response = await fetch(directory + name, { signal });
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  return response;
}

/** Fetch the stored gzip bytes as files, independent of HTTP content encoding. */
async function fetchGzip(
  directory: string,
  name: string,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  const { body } = await fetchFile(directory, name, signal);
  if (!body) throw new Error(`${name}: Empty response`);
  try {
    return await new Response(body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  } catch (error) {
    throw new Error(`${name}: Cannot decompress image`, { cause: error });
  }
}

export async function fetchLinuxSymbols(
  directory: string,
  signal: AbortSignal,
): Promise<ProfileSymbols> {
  const decoder = new TextDecoder();
  const load = async (name: string) =>
    parseGuestSymbols(decoder.decode(await fetchGzip(directory, name, signal)));
  const [kernel, firmware] = await Promise.all([
    load(linuxSymbolFiles[0]),
    load(linuxSymbolFiles[1]),
  ]);
  return { kernel, firmware };
}

export async function fetchLinuxImages(directory: string, signal: AbortSignal): Promise<LinuxBoot> {
  async function readRuntimeSize(): Promise<number> {
    const response = await fetchFile(directory, footprintFile, signal);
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
    fetchGzip(directory, firmwareFile, signal),
    fetchGzip(directory, kernelFile, signal),
    fetchGzip(directory, initramfsFile, signal),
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
