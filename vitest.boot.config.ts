import { defineConfig } from "vitest/config";
import config from "./vitest.config.js";

export default defineConfig({
  ssr: config.ssr,
  test: {
    include: ["tests/boot/**/*.test.ts"],
    environment: "node",
    silent: false,
    testTimeout: 60_000,
  },
});
