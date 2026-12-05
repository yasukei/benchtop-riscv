import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type APIResponse, type Response } from "@playwright/test";
import { linuxImageFiles } from "../src/linux-images.js";

const fixture = new URL("../../../tests/fixtures/linux-rv32/", import.meta.url);
const bootTimeout = 120_000;
const prompt = "benchtop-riscv:#";

async function readLinuxAssets(baseURL: string) {
  const manifest = await readFile(new URL("SHA256SUMS", fixture));
  const key = createHash("sha256").update(manifest).digest("hex");
  const digests = new Map(
    manifest
      .toString("utf8")
      .trimEnd()
      .split("\n")
      .map((line) => {
        const [digest, file] = line.split("  ");
        return [file, digest] as const;
      }),
  );
  return { directory: new URL(`linux/${key}/`, baseURL), digests };
}

async function expectAssetDigest(response: Response | APIResponse, digest: string | undefined) {
  const url = response.url();
  expect(response.ok(), url).toBe(true);
  expect(response.headers()["content-encoding"], url).toBeUndefined();
  expect(
    createHash("sha256")
      .update(await response.body())
      .digest("hex"),
    url,
  ).toBe(digest);
}

test("boots the pinned Linux guest and runs a command in its terminal", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(bootTimeout * 2 + 30_000);
  const boot = page.getByRole("button", { name: "Boot Linux" });
  const terminal = page.getByRole("region", { name: "Linux terminal" });
  const rows = terminal.getByRole("listitem");
  const input = terminal.getByRole("textbox");
  const status = page.getByLabel("Execution status");

  const pages = new URL(baseURL!).pathname === "/benchtop-riscv/";
  const { directory, digests } = await readLinuxAssets(baseURL!);
  const bootUrls = linuxImageFiles.map((file) => new URL(file, directory).href);
  const requested: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.includes("/linux/")) requested.push(request.url());
  });
  await page.goto("./");
  await expect(boot).toBeEnabled();
  await expect(page.getByRole("link", { name: "Download Linux guest source" })).toBeVisible();
  expect(requested).toEqual([]);

  const checks = pages
    ? linuxImageFiles.map(async (file, index) => {
        const response = await page.waitForResponse((item) => item.url() === bootUrls[index]);
        await expectAssetDigest(response, digests.get(file));
      })
    : [];
  const started = performance.now();
  await Promise.all([
    ...checks,
    (async () => {
      await boot.focus();
      await boot.press("Enter");
      await expect(rows.filter({ hasText: prompt })).toHaveText(prompt, { timeout: bootTimeout });
      console.log(
        `Linux boot to prompt (${new URL(baseURL!).pathname}): ${((performance.now() - started) / 1000).toFixed(2)} s`,
      );
    })(),
  ]);

  await expect(status).toHaveText("running");
  await expect(input).toBeEditable();
  await input.pressSequentially("echo a$((1+1))c");
  await input.press("ArrowLeft");
  await input.press("Delete");
  await input.pressSequentially("b");
  await input.press("Enter");
  // The command echo cannot produce this exact output line followed by a fresh prompt.
  await expect
    .poll(async () => (await rows.allTextContents()).map((line) => line.trim()).join("\n"))
    .toMatch(/^a2b\nbenchtop-riscv:#$/m);

  await input.pressSequentially("sleep 2");
  const sleepStarted = performance.now();
  await input.press("Enter");
  await expect
    .poll(async () => (await rows.allTextContents()).map((line) => line.trim()).join("\n"), {
      timeout: 10_000,
      intervals: [20, 50, 100],
    })
    .toMatch(/^benchtop-riscv:# sleep 2\nbenchtop-riscv:#$/m);
  const sleepElapsed = performance.now() - sleepStarted;
  expect(sleepElapsed).toBeGreaterThanOrEqual(2_000);
  expect(sleepElapsed).toBeLessThanOrEqual(10_000);
  console.log(
    `Linux sleep 2 (${new URL(baseURL!).pathname}): ${(sleepElapsed / 1000).toFixed(2)} s`,
  );

  await expect(input).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(input).not.toBeFocused();
  const pause = page.getByRole("button", { name: "Pause" });
  await pause.click();
  await expect(status).toHaveText("paused");
  await expect(input).not.toBeEditable();
  await page.getByRole("button", { name: "Step" }).click();
  await expect(status).toHaveText("paused");
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(status).toHaveText("running");

  await page.getByRole("button", { name: "Reset" }).click();
  await expect(rows.filter({ hasText: "a2b" })).toHaveCount(0);
  await expect(rows.filter({ hasText: prompt })).toHaveText(prompt, { timeout: bootTimeout });
  await expect(status).toHaveText("running");
  expect(requested).toHaveLength(4);
  expect(requested.toSorted()).toEqual(bootUrls.toSorted());
});

test("serves both pinned Linux symbol tables", async ({ request, baseURL }) => {
  const { directory, digests } = await readLinuxAssets(baseURL!);
  for (const file of ["vmlinux.sym.gz", "fw_dynamic.sym.gz"]) {
    const response = await request.get(new URL(file, directory).href);
    await expectAssetDigest(response, digests.get(file));
  }
});

test("reports a Linux download failure and leaves ELF loading available", async ({ page }) => {
  await page.route("**/linux/*/Image.gz", (route) => route.fulfill({ status: 503 }));
  await page.goto("./");
  const boot = page.getByRole("button", { name: "Boot Linux" });
  await boot.click();
  await expect(page.getByRole("alert")).toHaveText("Linux boot failed · Image.gz: HTTP 503");
  await expect(boot).toBeEnabled();
  await expect(page.getByLabel("ELF file")).toBeEnabled();
  await expect(page.getByRole("button", { name: "Reset" })).toBeDisabled();
});
