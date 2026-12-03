import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";

interface SourceArchive {
  url: string;
  sha256: string;
  sizeBytes: number;
}

const maxArchiveBytes = 250 * 1024 * 1024;

export async function stagePagesSource(
  archive: SourceArchive,
  assetDirectory: string,
  fetchArchive = fetch,
): Promise<void> {
  if (!Number.isSafeInteger(archive.sizeBytes) || archive.sizeBytes <= 0) {
    throw new Error("Invalid pinned size for the Linux corresponding source archive");
  }
  if (archive.sizeBytes > maxArchiveBytes) {
    throw new Error("Linux corresponding source archive exceeds the 250 MiB Pages limit");
  }

  const response = await fetchArchive(archive.url);
  if (!response.ok || !response.body) {
    throw new Error(
      `Cannot download the Linux corresponding source archive: HTTP ${response.status}`,
    );
  }

  const file = basename(new URL(archive.url).pathname);
  const temporaryDirectory = await mkdtemp(join(assetDirectory, ".source-"));
  try {
    const temporaryFile = join(temporaryDirectory, file);
    const hash = createHash("sha256");
    let bytes = 0;
    await pipeline(
      response.body,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          bytes += chunk.byteLength;
          if (bytes > maxArchiveBytes) {
            throw new Error("Linux corresponding source archive exceeds the 250 MiB Pages limit");
          }
          if (bytes > archive.sizeBytes) {
            throw new Error("Linux corresponding source archive exceeds its pinned size");
          }
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(temporaryFile),
    );
    if (hash.digest("hex") !== archive.sha256) {
      throw new Error("Linux corresponding source archive SHA-256 mismatch");
    }
    if (bytes !== archive.sizeBytes) {
      throw new Error("Linux corresponding source archive size mismatch");
    }
    await rename(temporaryFile, join(assetDirectory, file));
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
