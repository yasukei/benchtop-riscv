import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream";
import { defineConfig, type Connect } from "vite";
import { stagePagesSource } from "../../scripts/linux-rv32/pages-source.js";
import correspondingSource from "../../tests/fixtures/linux-rv32/corresponding-source.json" with { type: "json" };
import { linuxImageFiles, linuxSymbolFiles } from "./src/linux-images.js";

const fixtureDirectory = resolve(import.meta.dirname, "../../tests/fixtures/linux-rv32");

function serveLinuxFiles(
  path: string,
  directory: string,
  files: ReadonlySet<string>,
): Connect.NextHandleFunction {
  return (request, response, next) => {
    if ((request.method !== "GET" && request.method !== "HEAD") || !request.url?.startsWith(path)) {
      return next();
    }
    const name = request.url.slice(path.length).split("?")[0]!;
    if (!files.has(name)) return next();
    const file = join(directory, name);
    const stats = statSync(file, { throwIfNoEntry: false });
    if (!stats?.isFile()) return next();

    // Vite preview treats .gz files as HTTP-encoded responses. These downloads are gzip files.
    response.setHeader(
      "Content-Type",
      name.endsWith(".gz")
        ? "application/gzip"
        : name.endsWith(".json")
          ? "application/json"
          : "text/plain",
    );
    response.setHeader("Content-Length", stats.size);
    if (request.method === "HEAD") response.end();
    else pipeline(createReadStream(file), response, () => {});
  };
}

export default defineConfig(({ mode }) => {
  const files = new Map(
    [...linuxImageFiles, ...linuxSymbolFiles, "SHA256SUMS"].map((file) => [
      file,
      readFileSync(join(fixtureDirectory, file)),
    ]),
  );
  const key = createHash("sha256").update(files.get("SHA256SUMS")!).digest("hex");
  const directory = `linux/${key}/`;
  const publishSource = mode === "pages-release";
  const sourceName = basename(new URL(correspondingSource.url).pathname);

  return {
    define: {
      __LINUX_ASSETS__: JSON.stringify({
        directory,
        sourceHref: publishSource ? sourceName : correspondingSource.url,
        sourceIsLocal: publishSource,
      }),
    },
    resolve: {
      conditions: ["@benchtop-riscv/source", "module", "browser", "development|production"],
    },
    build: {
      emptyOutDir: false,
      license: { fileName: "third-party-licenses.md" },
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [{ name: "xterm", test: /[\\/]@xterm[\\/]xterm[\\/]/ }],
          },
        },
      },
    },
    plugins: [
      {
        name: "linux-guest-assets",
        configureServer(server) {
          server.middlewares.use(
            serveLinuxFiles(
              server.config.base + directory,
              fixtureDirectory,
              new Set(files.keys()),
            ),
          );
        },
        configurePreviewServer(server) {
          const { base, root, build } = server.config;
          server.middlewares.use(
            serveLinuxFiles(
              base + directory,
              resolve(root, build.outDir, directory),
              new Set([...files.keys(), sourceName]),
            ),
          );
        },
        generateBundle() {
          for (const [file, source] of files) {
            this.emitFile({ type: "asset", fileName: directory + file, source });
          }
        },
        async writeBundle({ dir }) {
          if (publishSource && dir) {
            await stagePagesSource(correspondingSource, join(dir, directory));
          }
        },
      },
    ],
  };
});
