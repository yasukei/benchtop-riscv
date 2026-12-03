import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stagePagesSource } from "../../scripts/linux-rv32/pages-source.js";

const fileName = "corresponding-source.tar.gz";
const bytes = "source archive bytes";
const archive = {
  url: `https://example.com/${fileName}`,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  sizeBytes: bytes.length,
};
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "benchtop-pages-source-"));
});

afterEach(async () => {
  await rm(directory, { force: true, recursive: true });
});

it("stages the exact archive bytes under the release asset's name", async () => {
  const download = vi.fn(async () => new Response(bytes));
  await stagePagesSource(archive, directory, download);
  expect(download).toHaveBeenCalledWith(archive.url);
  expect(await readdir(directory)).toEqual([fileName]);
  expect(await readFile(join(directory, fileName), "utf8")).toBe(bytes);
});

it("rejects an archive with the wrong digest without leaving a file", async () => {
  await expect(
    stagePagesSource({ ...archive, sha256: "0".repeat(64) }, directory, async () => {
      return new Response(bytes);
    }),
  ).rejects.toThrow("SHA-256 mismatch");
  expect(await readdir(directory)).toEqual([]);
});

it("rejects a pinned archive over 250 MiB before fetching it", async () => {
  const download = vi.fn();
  await expect(
    stagePagesSource({ ...archive, sizeBytes: 250 * 1024 * 1024 + 1 }, directory, download),
  ).rejects.toThrow("250 MiB Pages limit");
  expect(download).not.toHaveBeenCalled();
  expect(await readdir(directory)).toEqual([]);
});

it("bounds the transfer when the response is bigger than the pinned size", async () => {
  await expect(
    stagePagesSource(archive, directory, async () => new Response(bytes + "extra")),
  ).rejects.toThrow("exceeds its pinned size");
  expect(await readdir(directory)).toEqual([]);
});
