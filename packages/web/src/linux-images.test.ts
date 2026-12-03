import { afterEach, expect, it, vi } from "vitest";
import { fetchLinuxImages, linuxImageFiles } from "./linux-images.js";

afterEach(() => vi.unstubAllGlobals());

function gzipResponse(text: string): Response {
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")));
}

it("fetches and inflates the three images and sends the recorded runtime size", async () => {
  const fetch = vi.fn<(url: string, options: RequestInit) => Promise<Response>>(async (url) => {
    const file = url.split("/").at(-1);
    return file?.endsWith(".gz")
      ? gzipResponse(file)
      : Response.json({ hartCount: 1, runtimeSize: 320512 });
  });
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  const result = await fetchLinuxImages("/benchtop-riscv/linux/digest/", signal);
  const decoder = new TextDecoder();
  expect(result.firmware).toMatchObject({ format: "raw", runtimeSize: 320512 });
  expect(
    [result.firmware.image, result.kernel, result.initramfs].map((bytes) => decoder.decode(bytes)),
  ).toEqual(linuxImageFiles.slice(0, 3));
  expect(fetch.mock.calls).toEqual(
    linuxImageFiles.map((file) => [`/benchtop-riscv/linux/digest/${file}`, { signal }]),
  );
});

it.each([
  ["request failure", "Image.gz: HTTP 404", () => new Response(null, { status: 404 })],
  ["invalid gzip", "Image.gz: Cannot decompress image", () => new Response("not gzip")],
])("names the affected image on %s", async (_case, message, fail) => {
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/Image.gz")) return fail();
    return url.endsWith(".gz")
      ? gzipResponse("ok")
      : Response.json({ hartCount: 1, runtimeSize: 320512 });
  });
  await expect(fetchLinuxImages("/linux/digest/", new AbortController().signal)).rejects.toThrow(
    message,
  );
});

it("rejects a firmware footprint for a different hart count", async () => {
  vi.stubGlobal("fetch", async (url: string) => {
    return url.endsWith(".gz")
      ? gzipResponse("ok")
      : Response.json({ hartCount: 2, runtimeSize: 320512 });
  });
  await expect(fetchLinuxImages("/linux/digest/", new AbortController().signal)).rejects.toThrow(
    "firmware-footprint.json: Expected a positive runtimeSize for one hart",
  );
});
